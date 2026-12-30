/*
 * fleet-helper: read-only hardware sensor reader for Apple Silicon Macs (fleet-dash, spec 4.3).
 *
 *   fleet-helper --version          print the version line and exit 0
 *   fleet-helper --once             print the hello line and one "h" line, exit 0
 *   fleet-helper --stream <seconds> print the hello line, then one "h" line every <seconds>
 *
 * Output is NDJSON, one object per line, flushed after every line:
 *   {"t":"h-hello","series":["fan/0/rpm", ...]}
 *   {"t":"h","v":{"fan/0/rpm":2920, ...},"f":["power/cpu/watts"]}
 *
 * Rules this program keeps:
 *   - never needs sudo, never writes a file, never reads standard input;
 *   - a read that fails never aborts the program: the name goes into "f" for that round;
 *   - a value that cannot be sanity-checked is never printed (no NaN, no sentinel, no zero fill);
 *   - nothing is hard-coded per chip: sensors are enumerated and only what answers is listed.
 *
 * Sources (all admin-free):
 *   fans, system power   AppleSMC user client (IOConnectCallStructMethod, selector 2)
 *   temperatures         IOHIDEventSystemClient thermal sensors (usage page 0xff00, usage 5)
 *   cpu / gpu power      IOReport "Energy Model" cumulative energy counters
 *   SSD health, wear     NVMe SMART user client (public header NVMeSMARTLibExternal.h)
 *   per-core cpu usage   host_processor_info(PROCESSOR_CPU_LOAD_INFO)
 *
 * The private interfaces (HID event system, IOReport) are resolved with dlsym at run time so that a
 * missing symbol on some macOS release only removes those values instead of breaking the build.
 *
 * Test-only switch (never set in production): environment variable FLEET_HELPER_TEST
 *   no-sensors   every reader reports "unavailable": empty series, the program keeps running
 *   fail-reads   series are discovered normally, but every later read fails (exercises "f")
 *   selftest     print the results of the pure decision functions (sanity ranges, sensor grouping,
 *                SSD health mapping, per-core arithmetic) as one JSON line and exit
 */

#include <CoreFoundation/CoreFoundation.h>
#include <IOKit/IOKitLib.h>
#include <IOKit/storage/nvme/NVMeSMARTLibExternal.h>
#include <dlfcn.h>
#include <errno.h>
#include <math.h>
#include <mach/mach.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/event.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

/* MACH_PORT_NULL = "default main port"; works on every macOS (kIOMainPortDefault needs 12+) */
#define MAIN_PORT ((mach_port_t)0)

#ifndef FLEET_HELPER_VERSION
#define FLEET_HELPER_VERSION "0.0.0-dev"
#endif

/* ------------------------------------------------------------------ limits and shared types */

#define MAX_SERIES 640
#define NAME_LEN 64
#define LINE_MAX_BYTES 32768

#define TEMP_MIN_C 10.0 /* readings outside (TEMP_MIN_C, TEMP_MAX_C] are sentinels, not temperatures */
#define TEMP_MAX_C 120.0
#define FAN_MAX_RPM 30000.0
#define POWER_MAX_W 1000.0
#define ENERGY_PROBE_USEC 400000 /* startup window used to decide whether energy counters move */
#define SSD_REFRESH_NS (60ULL * 1000000000ULL)

typedef struct {
  char name[NAME_LEN];
  double v;
  int ok; /* 1 = value, 0 = read failed this round */
} Reading;

static Reading g_rd[MAX_SERIES]; /* readings produced by the current round */
static int g_nrd;

static char g_series[MAX_SERIES][NAME_LEN]; /* names announced in the hello line */
static int g_nseries;

static int g_mode_no_sensors; /* FLEET_HELPER_TEST=no-sensors */
static int g_mode_fail_reads; /* FLEET_HELPER_TEST=fail-reads */

/* ---- sanity checks (pure functions; also exercised by FLEET_HELPER_TEST=selftest) */
static int temp_sane(double v) { return isfinite(v) && v > TEMP_MIN_C && v <= TEMP_MAX_C; }
static int fan_sane(double v) { return isfinite(v) && v >= 0.0 && v <= FAN_MAX_RPM; }
static int power_sane(double v) { return isfinite(v) && v >= 0.0 && v <= POWER_MAX_W; }

static void add_series(const char *name) {
  if (g_nseries < MAX_SERIES) snprintf(g_series[g_nseries++], NAME_LEN, "%s", name);
}
static void emit_ok(const char *name, double v) {
  if (g_nrd < MAX_SERIES && isfinite(v)) {
    snprintf(g_rd[g_nrd].name, NAME_LEN, "%s", name);
    g_rd[g_nrd].v = v;
    g_rd[g_nrd].ok = 1;
    g_nrd++;
  } else if (g_nrd < MAX_SERIES) {
    snprintf(g_rd[g_nrd].name, NAME_LEN, "%s", name);
    g_rd[g_nrd].ok = 0;
    g_nrd++;
  }
}
static void emit_fail(const char *name) {
  if (g_nrd < MAX_SERIES) {
    snprintf(g_rd[g_nrd].name, NAME_LEN, "%s", name);
    g_rd[g_nrd].ok = 0;
    g_nrd++;
  }
}

static uint64_t now_ns(void) { return clock_gettime_nsec_np(CLOCK_UPTIME_RAW); }

static void cfstr_to_c(CFStringRef s, char *out, size_t n) {
  out[0] = 0;
  if (s != NULL && CFGetTypeID(s) == CFStringGetTypeID()) CFStringGetCString(s, out, (CFIndex)n, kCFStringEncodingUTF8);
}

/* ------------------------------------------------------------------ output (broken pipe = quiet exit) */

static void write_all(const char *p, size_t n) {
  while (n > 0) {
    ssize_t w = write(STDOUT_FILENO, p, n);
    if (w < 0) {
      if (errno == EINTR) continue;
      _exit(0); /* EPIPE or any other error: the reader is gone, leave without noise */
    }
    p += w;
    n -= (size_t)w;
  }
}

typedef struct {
  char *p;
  size_t n, cap;
} Buf;

static void b_put(Buf *b, const char *fmt, ...) {
  if (b->n + 1 >= b->cap) return;
  va_list ap;
  va_start(ap, fmt);
  int w = vsnprintf(b->p + b->n, b->cap - b->n, fmt, ap);
  va_end(ap);
  if (w > 0) {
    b->n += (size_t)w;
    if (b->n >= b->cap) b->n = b->cap - 1;
  }
}

/* names only ever contain [A-Za-z0-9._-/], so no JSON escaping is needed; enforced by name_ok() */
static int name_ok(const char *s) {
  for (; *s; s++) {
    unsigned char c = (unsigned char)*s;
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '.' || c == '_' || c == '-' || c == '/'))
      return 0;
  }
  return 1;
}

static void print_hello(void) {
  static char line[LINE_MAX_BYTES];
  Buf b = {line, 0, sizeof line};
  b_put(&b, "{\"t\":\"h-hello\",\"series\":[");
  for (int i = 0; i < g_nseries; i++) b_put(&b, "%s\"%s\"", i ? "," : "", g_series[i]);
  b_put(&b, "]}\n");
  write_all(line, b.n);
}

static void print_round(void) {
  static char line[LINE_MAX_BYTES];
  Buf b = {line, 0, sizeof line};
  int first = 1;
  b_put(&b, "{\"t\":\"h\",\"v\":{");
  for (int i = 0; i < g_nrd; i++) {
    if (!g_rd[i].ok || !name_ok(g_rd[i].name)) continue;
    b_put(&b, "%s\"%s\":%.6g", first ? "" : ",", g_rd[i].name, g_rd[i].v);
    first = 0;
  }
  b_put(&b, "},\"f\":[");
  first = 1;
  for (int i = 0; i < g_nrd; i++) {
    if (g_rd[i].ok || !name_ok(g_rd[i].name)) continue;
    b_put(&b, "%s\"%s\"", first ? "" : ",", g_rd[i].name);
    first = 0;
  }
  b_put(&b, "]}\n");
  write_all(line, b.n);
}

/* ------------------------------------------------------------------ SMC (fans, system power) */

typedef struct {
  char major, minor, build, reserved[1];
  uint16_t release;
} SMCVers;
typedef struct {
  uint16_t version, length;
  uint32_t cpuPLimit, gpuPLimit, memPLimit;
} SMCPLimit;
typedef struct {
  uint32_t dataSize;
  uint32_t dataType;
  char dataAttributes;
} SMCKeyInfo;
typedef struct {
  uint32_t key;
  SMCVers vers;
  SMCPLimit pLimit;
  SMCKeyInfo keyInfo;
  uint8_t result;
  uint8_t status;
  uint8_t data8;
  uint32_t data32;
  uint8_t bytes[32];
} SMCKeyData;
_Static_assert(sizeof(SMCKeyData) == 80, "SMCKeyData must match the kernel struct layout");

enum { SMC_SELECTOR = 2, SMC_CMD_READ = 5, SMC_CMD_INFO = 9 };
#define FOURCC(a, b, c, d) (((uint32_t)(a) << 24) | ((uint32_t)(b) << 16) | ((uint32_t)(c) << 8) | (uint32_t)(d))
#define SMC_TYPE_FLT FOURCC('f', 'l', 't', ' ')
#define SMC_TYPE_UI8 FOURCC('u', 'i', '8', ' ')

static io_connect_t g_smc = IO_OBJECT_NULL;

typedef struct {
  uint32_t key;
  SMCKeyInfo info;
  int ok;
} SmcKey;

static int smc_open(void) {
  const char *classes[] = {"AppleSMC", "AppleSMCKeysEndpoint", NULL};
  for (int i = 0; classes[i]; i++) {
    io_service_t s = IOServiceGetMatchingService(MAIN_PORT, IOServiceMatching(classes[i]));
    if (s == IO_OBJECT_NULL) continue;
    io_connect_t c = IO_OBJECT_NULL;
    kern_return_t kr = IOServiceOpen(s, mach_task_self(), 0, &c);
    IOObjectRelease(s);
    if (kr == KERN_SUCCESS && c != IO_OBJECT_NULL) {
      g_smc = c;
      return 1;
    }
  }
  return 0;
}

static int smc_call(const SMCKeyData *in, SMCKeyData *out) {
  size_t outSize = sizeof(SMCKeyData);
  memset(out, 0, sizeof(*out));
  kern_return_t kr = IOConnectCallStructMethod(g_smc, SMC_SELECTOR, in, sizeof(SMCKeyData), out, &outSize);
  return kr == KERN_SUCCESS && out->result == 0;
}

static void smc_key_init(SmcKey *k, uint32_t key) {
  SMCKeyData in, out;
  memset(&in, 0, sizeof in);
  in.key = key;
  in.data8 = SMC_CMD_INFO;
  k->key = key;
  k->ok = g_smc != IO_OBJECT_NULL && smc_call(&in, &out);
  if (k->ok) k->info = out.keyInfo;
}

static int smc_read_bytes(const SmcKey *k, uint8_t *bytes32) {
  if (!k->ok) return 0;
  SMCKeyData in, out;
  memset(&in, 0, sizeof in);
  in.key = k->key;
  in.keyInfo = k->info;
  in.data8 = SMC_CMD_READ;
  if (!smc_call(&in, &out)) return 0;
  memcpy(bytes32, out.bytes, 32);
  return 1;
}

static int smc_read_flt(const SmcKey *k, double *v) {
  uint8_t b[32];
  if (!k->ok || k->info.dataType != SMC_TYPE_FLT || k->info.dataSize != 4) return 0;
  if (!smc_read_bytes(k, b)) return 0;
  float f;
  memcpy(&f, b, 4);
  *v = (double)f;
  return isfinite(*v);
}

static int smc_read_u8(const SmcKey *k, unsigned *v) {
  uint8_t b[32];
  if (!k->ok || k->info.dataType != SMC_TYPE_UI8 || k->info.dataSize != 1) return 0;
  if (!smc_read_bytes(k, b)) return 0;
  *v = b[0];
  return 1;
}

/* ---- fans */

#define MAX_FANS 16
static SmcKey g_fan_key[MAX_FANS];
static int g_fan_idx[MAX_FANS];
static int g_nfans;

static int fan_read(const SmcKey *k, double *rpm) {
  return smc_read_flt(k, rpm) && fan_sane(*rpm);
}

static void fans_init(void) {
  if (g_smc == IO_OBJECT_NULL) return;
  SmcKey num;
  smc_key_init(&num, FOURCC('F', 'N', 'u', 'm'));
  unsigned n = 0;
  if (!smc_read_u8(&num, &n)) return;
  if (n > MAX_FANS) n = MAX_FANS;
  for (unsigned i = 0; i < n; i++) {
    char key[5];
    snprintf(key, sizeof key, "F%uAc", i);
    SmcKey k;
    smc_key_init(&k, FOURCC(key[0], key[1], key[2], key[3]));
    double rpm;
    if (!fan_read(&k, &rpm)) continue; /* this fan does not answer: do not announce it */
    g_fan_key[g_nfans] = k;
    g_fan_idx[g_nfans] = (int)i;
    g_nfans++;
    char name[NAME_LEN];
    snprintf(name, sizeof name, "fan/%u/rpm", i);
    add_series(name);
  }
}

static void fans_read(void) {
  for (int i = 0; i < g_nfans; i++) {
    char name[NAME_LEN];
    snprintf(name, sizeof name, "fan/%d/rpm", g_fan_idx[i]);
    double rpm;
    if (!g_mode_fail_reads && fan_read(&g_fan_key[i], &rpm)) emit_ok(name, rpm);
    else emit_fail(name);
  }
}

/* ---- system power */

static SmcKey g_pstr;
static int g_have_sys_power;

static int sys_power_read(double *w) { return smc_read_flt(&g_pstr, w) && power_sane(*w); }

static void sys_power_init(void) {
  if (g_smc == IO_OBJECT_NULL) return;
  smc_key_init(&g_pstr, FOURCC('P', 'S', 'T', 'R'));
  double w;
  if (sys_power_read(&w)) {
    g_have_sys_power = 1;
    add_series("power/system/watts");
  }
}

/* ------------------------------------------------------------------ temperatures (HID thermal sensors) */

typedef void *HidClient;
typedef void *HidService;
typedef void *HidEvent;
static HidClient (*p_hid_create)(CFAllocatorRef);
static int (*p_hid_set_matching)(HidClient, CFDictionaryRef);
static CFArrayRef (*p_hid_copy_services)(HidClient);
static CFTypeRef (*p_hid_svc_prop)(HidService, CFStringRef);
static HidEvent (*p_hid_svc_event)(HidService, int64_t, int32_t, int64_t);
static double (*p_hid_ev_float)(HidEvent, int32_t);

enum { HID_EVENT_TEMPERATURE = 15 };

/* group order = output order */
enum { G_CPU_PERF, G_CPU_EFF, G_GPU, G_SOC, G_SSD, G_BATTERY, G_COUNT };
static const char *const g_group_name[G_COUNT] = {"cpu-performance", "cpu-efficiency", "gpu", "soc", "ssd", "battery"};

#define MAX_SENSORS 512
typedef struct {
  HidService svc;
  int group; /* 0..G_COUNT-1, or -1 = counts only toward "hottest" */
} Sensor;
static CFArrayRef g_hid_services; /* retained for the process lifetime: keeps svc pointers valid */
static Sensor g_sensor[MAX_SENSORS];
static int g_nsensors;
static int g_group_live[G_COUNT]; /* announced in hello */
static int g_hottest_live;

static int contains_ci(const char *hay, const char *needle) {
  size_t nl = strlen(needle);
  for (; *hay; hay++)
    if (strncasecmp(hay, needle, nl) == 0) return 1;
  return 0;
}

/*
 * Grouping rule (documented in README): decided from the sensor's own product name only.
 *   ignored (not a thermal reading): ambient-light "als-temp*", PMU "tcal" (calibration reference)
 *   cpu-performance: pACC / pCPU / P-core        cpu-efficiency: eACC / eCPU / E-core
 *   gpu: GPU        ssd: NAND / SSD        battery: battery / gas gauge
 *   soc: PMU "tdie*" and SOC sensors (on-chip die temperature)
 *   everything else answers only through "hottest".
 * Returns -2 = ignore, -1 = hottest only, else group index.
 */
static int classify_sensor(const char *name) {
  if (contains_ci(name, "als-temp") || contains_ci(name, "tcal")) return -2;
  if (contains_ci(name, "pacc") || contains_ci(name, "pcpu") || contains_ci(name, "p-core")) return G_CPU_PERF;
  if (contains_ci(name, "eacc") || contains_ci(name, "ecpu") || contains_ci(name, "e-core")) return G_CPU_EFF;
  if (contains_ci(name, "gpu")) return G_GPU;
  if (contains_ci(name, "nand") || contains_ci(name, "ssd")) return G_SSD;
  if (contains_ci(name, "battery") || contains_ci(name, "gas gauge")) return G_BATTERY;
  if (contains_ci(name, "tdie") || contains_ci(name, "soc")) return G_SOC;
  return -1;
}

static int sensor_read(HidService svc, double *c) {
  HidEvent ev = p_hid_svc_event(svc, HID_EVENT_TEMPERATURE, 0, 0);
  if (ev == NULL) return 0;
  double v = p_hid_ev_float(ev, HID_EVENT_TEMPERATURE << 16);
  CFRelease((CFTypeRef)ev);
  if (!temp_sane(v)) return 0;
  *c = v;
  return 1;
}

static void temps_init(void) {
  p_hid_create = dlsym(RTLD_DEFAULT, "IOHIDEventSystemClientCreate");
  p_hid_set_matching = dlsym(RTLD_DEFAULT, "IOHIDEventSystemClientSetMatching");
  p_hid_copy_services = dlsym(RTLD_DEFAULT, "IOHIDEventSystemClientCopyServices");
  p_hid_svc_prop = (CFTypeRef(*)(HidService, CFStringRef))dlsym(RTLD_DEFAULT, "IOHIDServiceClientCopyProperty");
  p_hid_svc_event = dlsym(RTLD_DEFAULT, "IOHIDServiceClientCopyEvent");
  p_hid_ev_float = dlsym(RTLD_DEFAULT, "IOHIDEventGetFloatValue");
  if (!p_hid_create || !p_hid_set_matching || !p_hid_copy_services || !p_hid_svc_prop || !p_hid_svc_event || !p_hid_ev_float) return;

  int page = 0xff00, usage = 5; /* Apple vendor page, "temperature sensor" usage */
  CFNumberRef nPage = CFNumberCreate(NULL, kCFNumberIntType, &page);
  CFNumberRef nUsage = CFNumberCreate(NULL, kCFNumberIntType, &usage);
  const void *keys[2] = {CFSTR("PrimaryUsagePage"), CFSTR("PrimaryUsage")};
  const void *vals[2] = {nPage, nUsage};
  CFDictionaryRef match = CFDictionaryCreate(NULL, keys, vals, 2, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
  HidClient client = p_hid_create(NULL);
  if (client != NULL && match != NULL) {
    p_hid_set_matching(client, match);
    g_hid_services = p_hid_copy_services(client);
  }
  if (match) CFRelease(match);
  CFRelease(nPage);
  CFRelease(nUsage);
  if (g_hid_services == NULL) return;

  CFIndex n = CFArrayGetCount(g_hid_services);
  for (CFIndex i = 0; i < n && g_nsensors < MAX_SENSORS; i++) {
    HidService svc = (HidService)CFArrayGetValueAtIndex(g_hid_services, i);
    CFTypeRef prop = p_hid_svc_prop(svc, CFSTR("Product"));
    char name[128];
    cfstr_to_c((CFStringRef)prop, name, sizeof name);
    if (prop) CFRelease(prop);
    int g = classify_sensor(name);
    if (g == -2) continue;
    double c;
    if (!sensor_read(svc, &c)) continue; /* sentinel or no event: this sensor does not answer */
    g_sensor[g_nsensors].svc = svc;
    g_sensor[g_nsensors].group = g;
    g_nsensors++;
    g_hottest_live = 1;
    if (g >= 0) g_group_live[g] = 1;
  }
  for (int g = 0; g < G_COUNT; g++) {
    if (!g_group_live[g]) continue;
    char name[NAME_LEN];
    snprintf(name, sizeof name, "temp/%s/celsius", g_group_name[g]);
    add_series(name);
  }
  if (g_hottest_live) add_series("temp/hottest/celsius");
}

static void temps_read(void) {
  double sum[G_COUNT] = {0};
  int cnt[G_COUNT] = {0};
  double hottest = -1e9;
  int any = 0;
  if (!g_mode_fail_reads) {
    for (int i = 0; i < g_nsensors; i++) {
      double c;
      if (!sensor_read(g_sensor[i].svc, &c)) continue;
      if (g_sensor[i].group >= 0) {
        sum[g_sensor[i].group] += c;
        cnt[g_sensor[i].group]++;
      }
      if (c > hottest) hottest = c;
      any = 1;
    }
  }
  for (int g = 0; g < G_COUNT; g++) {
    if (!g_group_live[g]) continue;
    char name[NAME_LEN];
    snprintf(name, sizeof name, "temp/%s/celsius", g_group_name[g]);
    if (cnt[g] > 0) emit_ok(name, sum[g] / cnt[g]);
    else emit_fail(name);
  }
  if (g_hottest_live) {
    if (any) emit_ok("temp/hottest/celsius", hottest);
    else emit_fail("temp/hottest/celsius");
  }
}

/* ------------------------------------------------------------------ cpu / gpu power (IOReport energy) */

static CFMutableDictionaryRef (*p_ior_copy_group)(CFStringRef, CFStringRef, uint64_t, uint64_t, uint64_t);
static void *(*p_ior_subscribe)(void *, CFMutableDictionaryRef, CFMutableDictionaryRef *, uint64_t, CFTypeRef);
static CFDictionaryRef (*p_ior_samples)(void *, CFMutableDictionaryRef, CFTypeRef);
static CFStringRef (*p_ior_name)(CFDictionaryRef);
static CFStringRef (*p_ior_unit)(CFDictionaryRef);
static int64_t (*p_ior_int)(CFDictionaryRef, int32_t);

static void *g_ior_sub;
static CFMutableDictionaryRef g_ior_subbed;

typedef struct {
  int found; /* channel exists in this machine's Energy Model group */
  double joules; /* cumulative */
} EnergyAcc;

static int g_have_cpu_power, g_have_gpu_power;
static double g_prev_cpu_j, g_prev_gpu_j;
static uint64_t g_prev_energy_ns;
static int g_stash_valid; /* the startup probe already measured round 1 */
static double g_stash_cpu_w, g_stash_gpu_w;
static int g_stash_cpu_ok, g_stash_gpu_ok;

/* "CPU Energy", or "DIE_<n>_CPU Energy" on multi-die chips; 1 = cpu, 2 = gpu, 0 = not ours */
static int energy_kind(const char *name) {
  if (strncmp(name, "DIE_", 4) == 0) {
    const char *p = name + 4;
    while (*p >= '0' && *p <= '9') p++;
    if (*p == '_' && p > name + 4) name = p + 1;
  }
  if (strcmp(name, "CPU Energy") == 0) return 1;
  if (strcmp(name, "GPU Energy") == 0) return 2;
  return 0;
}

static double unit_to_joules(const char *u) {
  if (strcmp(u, "J") == 0) return 1.0;
  if (strcmp(u, "mJ") == 0) return 1e-3;
  if (strcmp(u, "uJ") == 0 || strcmp(u, "\xC2\xB5J") == 0) return 1e-6;
  if (strcmp(u, "nJ") == 0) return 1e-9;
  return 0.0; /* unknown unit: ignore the channel */
}

static int energy_sample(EnergyAcc *cpu, EnergyAcc *gpu) {
  memset(cpu, 0, sizeof *cpu);
  memset(gpu, 0, sizeof *gpu);
  if (g_ior_sub == NULL) return 0;
  CFDictionaryRef s = p_ior_samples(g_ior_sub, g_ior_subbed, NULL);
  if (s == NULL) return 0;
  CFArrayRef arr = CFDictionaryGetValue(s, CFSTR("IOReportChannels"));
  if (arr != NULL && CFGetTypeID(arr) == CFArrayGetTypeID()) {
    CFIndex n = CFArrayGetCount(arr);
    for (CFIndex i = 0; i < n; i++) {
      CFDictionaryRef ch = CFArrayGetValueAtIndex(arr, i);
      char name[96], unit[16];
      cfstr_to_c(p_ior_name(ch), name, sizeof name);
      int kind = energy_kind(name);
      if (kind == 0) continue;
      cfstr_to_c(p_ior_unit(ch), unit, sizeof unit);
      double scale = unit_to_joules(unit);
      if (scale == 0.0) continue;
      EnergyAcc *a = kind == 1 ? cpu : gpu;
      a->found = 1;
      a->joules += (double)p_ior_int(ch, 0) * scale;
    }
  }
  CFRelease(s);
  return 1;
}

/* watts from two cumulative readings; 0 = not a sane value */
static int watts_from(double j_prev, double j_now, double dt_s, double *w) {
  if (dt_s <= 0.0 || j_now < j_prev) return 0;
  *w = (j_now - j_prev) / dt_s;
  return power_sane(*w);
}

static void energy_init(void) {
  void *h = dlopen("/usr/lib/libIOReport.dylib", RTLD_NOW);
  if (h == NULL) return;
  p_ior_copy_group = dlsym(h, "IOReportCopyChannelsInGroup");
  p_ior_subscribe = dlsym(h, "IOReportCreateSubscription");
  p_ior_samples = dlsym(h, "IOReportCreateSamples");
  p_ior_name = dlsym(h, "IOReportChannelGetChannelName");
  p_ior_unit = dlsym(h, "IOReportChannelGetUnitLabel");
  p_ior_int = dlsym(h, "IOReportSimpleGetIntegerValue");
  if (!p_ior_copy_group || !p_ior_subscribe || !p_ior_samples || !p_ior_name || !p_ior_unit || !p_ior_int) return;
  CFMutableDictionaryRef channels = p_ior_copy_group(CFSTR("Energy Model"), NULL, 0, 0, 0);
  if (channels == NULL) return;
  g_ior_sub = p_ior_subscribe(NULL, channels, &g_ior_subbed, 0, NULL);
  if (g_ior_sub == NULL || g_ior_subbed == NULL) {
    g_ior_sub = NULL;
    return;
  }

  EnergyAcc c0, g0, c1, g1;
  if (!energy_sample(&c0, &g0)) return;
  uint64_t t0 = now_ns();
  usleep(ENERGY_PROBE_USEC);
  if (!energy_sample(&c1, &g1)) return;
  uint64_t t1 = now_ns();
  double dt = (double)(t1 - t0) / 1e9;

  double w;
  /* A CPU cannot draw 0 W: a cumulative counter that did not move is a dead source, not a reading.
     A GPU may be fully power-gated, so for the GPU a non-negative delta is enough. */
  if (c0.found && c1.found && watts_from(c0.joules, c1.joules, dt, &w) && c1.joules > c0.joules) {
    g_have_cpu_power = 1;
    g_stash_cpu_ok = 1;
    g_stash_cpu_w = w;
    add_series("power/cpu/watts");
  }
  if (g0.found && g1.found && watts_from(g0.joules, g1.joules, dt, &w)) {
    g_have_gpu_power = 1;
    g_stash_gpu_ok = 1;
    g_stash_gpu_w = w;
    add_series("power/gpu/watts");
  }
  g_prev_cpu_j = c1.joules;
  g_prev_gpu_j = g1.joules;
  g_prev_energy_ns = t1;
  g_stash_valid = g_have_cpu_power || g_have_gpu_power;
}

static void power_read(void) {
  if (g_have_sys_power) {
    double w;
    if (!g_mode_fail_reads && sys_power_read(&w)) emit_ok("power/system/watts", w);
    else emit_fail("power/system/watts");
  }
  if (!g_have_cpu_power && !g_have_gpu_power) return;
  if (g_stash_valid) { /* first round: use the measurement taken during the startup probe */
    g_stash_valid = 0;
    if (g_have_cpu_power) {
      if (!g_mode_fail_reads && g_stash_cpu_ok) emit_ok("power/cpu/watts", g_stash_cpu_w);
      else emit_fail("power/cpu/watts");
    }
    if (g_have_gpu_power) {
      if (!g_mode_fail_reads && g_stash_gpu_ok) emit_ok("power/gpu/watts", g_stash_gpu_w);
      else emit_fail("power/gpu/watts");
    }
    return;
  }
  EnergyAcc c, g;
  int sampled = !g_mode_fail_reads && energy_sample(&c, &g);
  uint64_t t = now_ns();
  double dt = (double)(t - g_prev_energy_ns) / 1e9;
  double w;
  if (g_have_cpu_power) {
    /* counter that did not move in a whole round = failed read (see energy_init) */
    if (sampled && c.found && c.joules > g_prev_cpu_j && watts_from(g_prev_cpu_j, c.joules, dt, &w)) emit_ok("power/cpu/watts", w);
    else emit_fail("power/cpu/watts");
  }
  if (g_have_gpu_power) {
    if (sampled && g.found && watts_from(g_prev_gpu_j, g.joules, dt, &w)) emit_ok("power/gpu/watts", w);
    else emit_fail("power/gpu/watts");
  }
  if (sampled) {
    if (c.found) g_prev_cpu_j = c.joules;
    if (g.found) g_prev_gpu_j = g.joules;
    g_prev_energy_ns = t;
  }
}

/* ------------------------------------------------------------------ SSD health and wear (NVMe SMART) */

#define MAX_SSD 8
typedef struct {
  char id[NAME_LEN]; /* BSD name of the whole disk, e.g. disk0 */
  IOCFPlugInInterface **plug;
  IONVMeSMARTInterface **smart;
  int have_cache;
  double health, wear;
  uint64_t cache_ns;
} Ssd;
static Ssd g_ssd[MAX_SSD];
static int g_nssd;

/* 0 healthy, 1 warning, 2 failed (rule documented in README) */
static int ssd_health_of(const NVMeSMARTData *d) {
  uint8_t w = d->CRITICAL_WARNING;
  if ((w & 0x04) || (w & 0x08) || d->PERCENTAGE_USED >= 100) return 2; /* reliability degraded / read-only / life used up */
  if (w != 0 || d->AVAILABLE_SPARE <= d->AVAILABLE_SPARE_THRESHOLD || d->PERCENTAGE_USED >= 90) return 1;
  return 0;
}

static int ssd_refresh(Ssd *s) {
  NVMeSMARTData d;
  memset(&d, 0, sizeof d);
  if ((*s->smart)->SMARTReadData(s->smart, &d) != kIOReturnSuccess) return 0;
  s->health = (double)ssd_health_of(&d);
  s->wear = (double)d.PERCENTAGE_USED;
  s->have_cache = 1;
  s->cache_ns = now_ns();
  return 1;
}

static void whole_disk_name(io_service_t dev, char *out, size_t n) {
  out[0] = 0;
  io_iterator_t it = IO_OBJECT_NULL;
  if (IORegistryEntryCreateIterator(dev, kIOServicePlane, kIORegistryIterateRecursively, &it) != KERN_SUCCESS) return;
  io_object_t e;
  while ((e = IOIteratorNext(it)) != IO_OBJECT_NULL) {
    if (IOObjectConformsTo(e, "IOMedia")) {
      CFTypeRef whole = IORegistryEntryCreateCFProperty(e, CFSTR("Whole"), NULL, 0);
      CFTypeRef bsd = IORegistryEntryCreateCFProperty(e, CFSTR("BSD Name"), NULL, 0);
      int isWhole = whole != NULL && CFGetTypeID(whole) == CFBooleanGetTypeID() && CFBooleanGetValue((CFBooleanRef)whole);
      if (isWhole && bsd != NULL) cfstr_to_c((CFStringRef)bsd, out, n);
      if (whole) CFRelease(whole);
      if (bsd) CFRelease(bsd);
      IOObjectRelease(e);
      if (out[0]) break;
      continue;
    }
    IOObjectRelease(e);
  }
  IOObjectRelease(it);
}

static void ssd_init(void) {
  CFMutableDictionaryRef match = CFDictionaryCreateMutable(NULL, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
  CFMutableDictionaryRef prop = CFDictionaryCreateMutable(NULL, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
  if (match == NULL || prop == NULL) return;
  CFDictionarySetValue(prop, CFSTR(kIOPropertyNVMeSMARTCapableKey), kCFBooleanTrue);
  CFDictionarySetValue(match, CFSTR("IOPropertyMatch"), prop);
  CFRelease(prop);
  io_iterator_t it = IO_OBJECT_NULL;
  if (IOServiceGetMatchingServices(MAIN_PORT, match, &it) != KERN_SUCCESS) return; /* consumes match */
  io_service_t svc;
  int ordinal = 0;
  while ((svc = IOIteratorNext(it)) != IO_OBJECT_NULL && g_nssd < MAX_SSD) {
    Ssd *s = &g_ssd[g_nssd];
    memset(s, 0, sizeof *s);
    SInt32 score;
    IOCFPlugInInterface **plug = NULL;
    if (IOCreatePlugInInterfaceForService(svc, kIONVMeSMARTUserClientTypeID, kIOCFPlugInInterfaceID, &plug, &score) == kIOReturnSuccess && plug) {
      IONVMeSMARTInterface **smart = NULL;
      HRESULT hr = (*plug)->QueryInterface(plug, CFUUIDGetUUIDBytes(kIONVMeSMARTInterfaceID), (LPVOID *)&smart);
      if (hr == S_OK && smart != NULL) {
        s->plug = plug;
        s->smart = smart;
        if (ssd_refresh(s)) {
          whole_disk_name(svc, s->id, sizeof s->id);
          if (!s->id[0] || !name_ok(s->id)) snprintf(s->id, sizeof s->id, "nvme%d", ordinal);
          for (int j = 0; j < g_nssd; j++) /* two devices with the same disk name: keep names unique */
            if (strcmp(g_ssd[j].id, s->id) == 0) snprintf(s->id, sizeof s->id, "nvme%d", ordinal);
          char name[NAME_LEN];
          snprintf(name, sizeof name, "ssd/%s/health", s->id);
          add_series(name);
          snprintf(name, sizeof name, "ssd/%s/wear", s->id);
          add_series(name);
          g_nssd++;
        } else {
          (*smart)->Release(smart);
          IODestroyPlugInInterface(plug);
        }
      } else {
        IODestroyPlugInInterface(plug);
      }
    }
    ordinal++;
    IOObjectRelease(svc);
  }
  IOObjectRelease(it);
}

static void ssd_read(void) {
  uint64_t t = now_ns();
  for (int i = 0; i < g_nssd; i++) {
    Ssd *s = &g_ssd[i];
    char hn[NAME_LEN], wn[NAME_LEN];
    snprintf(hn, sizeof hn, "ssd/%s/health", s->id);
    snprintf(wn, sizeof wn, "ssd/%s/wear", s->id);
    /* wear changes over months: ask the drive at most once a minute, repeat the cached answer in between */
    if (!g_mode_fail_reads && (!s->have_cache || t - s->cache_ns >= SSD_REFRESH_NS)) {
      if (!ssd_refresh(s)) s->have_cache = 0;
    }
    if (!g_mode_fail_reads && s->have_cache) {
      emit_ok(hn, s->health);
      emit_ok(wn, s->wear);
    } else {
      emit_fail(hn);
      emit_fail(wn);
    }
  }
}

/* ------------------------------------------------------------------ per-core cpu usage */

#define MAX_CORES 256
static int g_ncores;
static uint32_t g_prev_ticks[MAX_CORES][CPU_STATE_MAX];
static int g_have_prev_ticks;

static int ticks_snapshot(uint32_t out[][CPU_STATE_MAX], int expect) {
  natural_t n = 0;
  processor_info_array_t info = NULL;
  mach_msg_type_number_t cnt = 0;
  if (host_processor_info(mach_host_self(), PROCESSOR_CPU_LOAD_INFO, &n, &info, &cnt) != KERN_SUCCESS || info == NULL) return 0;
  int ok = (int)n == expect && n <= MAX_CORES;
  if (ok) {
    processor_cpu_load_info_data_t *ld = (processor_cpu_load_info_data_t *)info;
    for (natural_t i = 0; i < n; i++)
      for (int s = 0; s < CPU_STATE_MAX; s++) out[i][s] = ld[i].cpu_ticks[s];
  }
  vm_deallocate(mach_task_self(), (vm_address_t)info, cnt * sizeof(integer_t));
  return ok;
}

static void cores_init(void) {
  natural_t n = 0;
  processor_info_array_t info = NULL;
  mach_msg_type_number_t cnt = 0;
  if (host_processor_info(mach_host_self(), PROCESSOR_CPU_LOAD_INFO, &n, &info, &cnt) != KERN_SUCCESS || info == NULL) return;
  vm_deallocate(mach_task_self(), (vm_address_t)info, cnt * sizeof(integer_t));
  if (n == 0 || n > MAX_CORES) return;
  g_ncores = (int)n;
  for (int i = 0; i < g_ncores; i++) {
    char name[NAME_LEN];
    snprintf(name, sizeof name, "cpu/core%d/usage", i);
    add_series(name);
  }
}

/* busy percentage between two tick snapshots of one core; 0 = no usable interval (never a fake 0 %) */
static int core_usage(const uint32_t prev[CPU_STATE_MAX], const uint32_t now[CPU_STATE_MAX], double *pct) {
  uint32_t total = 0, idle = now[CPU_STATE_IDLE] - prev[CPU_STATE_IDLE];
  for (int s = 0; s < CPU_STATE_MAX; s++) total += now[s] - prev[s]; /* uint32 arithmetic: wrap-safe */
  if (total == 0 || idle > total) return 0;
  *pct = 100.0 * (double)(total - idle) / (double)total;
  return 1;
}

/* The first round has no previous counters: it only records them and reports nothing (no zeros, no "f"). */
static int g_cores_rounds;
static void cores_read(void) {
  if (g_ncores == 0) return;
  uint32_t now[MAX_CORES][CPU_STATE_MAX];
  int snap = ticks_snapshot(now, g_ncores);
  int first = g_cores_rounds++ == 0 || !g_have_prev_ticks;
  if (first) {
    if (snap) {
      memcpy(g_prev_ticks, now, sizeof(uint32_t) * CPU_STATE_MAX * (size_t)g_ncores);
      g_have_prev_ticks = 1;
    }
    return;
  }
  int ok = snap && !g_mode_fail_reads;
  for (int i = 0; i < g_ncores; i++) {
    char name[NAME_LEN];
    snprintf(name, sizeof name, "cpu/core%d/usage", i);
    if (!ok) {
      emit_fail(name);
      continue;
    }
    double pct;
    if (!core_usage(g_prev_ticks[i], now[i], &pct)) {
      emit_fail(name);
      continue;
    }
    emit_ok(name, pct);
  }
  if (snap) memcpy(g_prev_ticks, now, sizeof(uint32_t) * CPU_STATE_MAX * (size_t)g_ncores);
}

/* ------------------------------------------------------------------ main loop */

static int g_kq = -1;

/* Watch stdout for a closed reader while waiting, so a long interval does not delay the exit. */
static void watch_stdout_init(void) {
  g_kq = kqueue();
  if (g_kq < 0) return;
  struct kevent ev;
  EV_SET(&ev, STDOUT_FILENO, EVFILT_WRITE, EV_ADD | EV_CLEAR, 0, 0, NULL);
  if (kevent(g_kq, &ev, 1, NULL, 0, NULL) < 0) {
    close(g_kq);
    g_kq = -1;
  }
}

static void wait_until(uint64_t deadline_ns) {
  for (;;) {
    uint64_t t = now_ns();
    if (t >= deadline_ns) return;
    uint64_t left = deadline_ns - t;
    struct timespec ts = {(time_t)(left / 1000000000ULL), (long)(left % 1000000000ULL)};
    if (g_kq >= 0) {
      struct kevent out;
      int n = kevent(g_kq, NULL, 0, &out, 1, &ts);
      if (n > 0 && (out.flags & EV_EOF)) _exit(0);
      if (n < 0 && errno != EINTR) g_kq = -1;
    } else {
      nanosleep(&ts, NULL);
    }
  }
}

static void do_round(void) {
  g_nrd = 0;
  fans_read();
  temps_read();
  power_read();
  ssd_read();
  cores_read();
  print_round();
}

static void init_all(void) {
  if (g_mode_no_sensors) return; /* every reader unavailable: empty series, program still runs */
  smc_open();
  fans_init();
  temps_init();
  sys_power_init();
  energy_init();
  ssd_init();
  cores_init();
}

/* FLEET_HELPER_TEST=selftest: print the results of the pure decision functions as one JSON line. */
static void selftest(void) {
  static char line[LINE_MAX_BYTES];
  Buf b = {line, 0, sizeof line};
  const double temps[] = {-9200, -999, 0, 10, 10.1, 25, 120, 120.1, NAN, INFINITY};
  b_put(&b, "{\"t\":\"selftest\",\"temp_sane\":[");
  for (size_t i = 0; i < sizeof temps / sizeof *temps; i++) b_put(&b, "%s[\"%g\",%d]", i ? "," : "", temps[i], temp_sane(temps[i]));
  const double fans[] = {-1, 0, 30000, 30001, NAN};
  b_put(&b, "],\"fan_sane\":[");
  for (size_t i = 0; i < sizeof fans / sizeof *fans; i++) b_put(&b, "%s[\"%g\",%d]", i ? "," : "", fans[i], fan_sane(fans[i]));
  const double watts[] = {-0.1, 0, 1000, 1000.1, NAN};
  b_put(&b, "],\"power_sane\":[");
  for (size_t i = 0; i < sizeof watts / sizeof *watts; i++) b_put(&b, "%s[\"%g\",%d]", i ? "," : "", watts[i], power_sane(watts[i]));
  const char *sensors[] = {"PMU tdie7", "pACC MTR Temp Sensor0", "eACC MTR Temp Sensor3", "GPU MTR Temp Sensor1", "NAND CH0 temp",
                           "gas gauge battery", "SOC MTR Temp Sensor0", "PMU tdev1", "als-temp-1", "PMU tcal", "Some New Sensor"};
  b_put(&b, "],\"classify\":[");
  for (size_t i = 0; i < sizeof sensors / sizeof *sensors; i++) {
    int g = classify_sensor(sensors[i]);
    b_put(&b, "%s[\"%s\",\"%s\"]", i ? "," : "", sensors[i], g == -2 ? "ignored" : g == -1 ? "hottest-only" : g_group_name[g]);
  }
  const char *channels[] = {"CPU Energy", "DIE_1_CPU Energy", "GPU Energy", "DIE_0_GPU Energy", "DRAM0", "PCPU", "DIE__CPU Energy", "DIE_x_CPU Energy", "ANE0"};
  b_put(&b, "],\"energy_kind\":[");
  for (size_t i = 0; i < sizeof channels / sizeof *channels; i++) b_put(&b, "%s[\"%s\",%d]", i ? "," : "", channels[i], energy_kind(channels[i]));
  const char *units[] = {"J", "mJ", "uJ", "nJ", "kWh", ""};
  b_put(&b, "],\"unit_to_joules\":[");
  for (size_t i = 0; i < sizeof units / sizeof *units; i++) b_put(&b, "%s[\"%s\",%g]", i ? "," : "", units[i], unit_to_joules(units[i]));
  struct { uint8_t warn, used, spare, thr; } ssd[] = {{0, 0, 100, 99}, {0, 50, 100, 10}, {1, 0, 100, 10}, {2, 0, 100, 10}, {4, 0, 100, 10},
                                                       {8, 0, 100, 10}, {16, 0, 100, 10}, {0, 89, 100, 10}, {0, 90, 100, 10}, {0, 99, 100, 10},
                                                       {0, 100, 100, 10}, {0, 255, 100, 10}, {0, 10, 10, 10}, {0, 10, 5, 10}};
  b_put(&b, "],\"ssd_health\":[");
  for (size_t i = 0; i < sizeof ssd / sizeof *ssd; i++) {
    NVMeSMARTData d;
    memset(&d, 0, sizeof d);
    d.CRITICAL_WARNING = ssd[i].warn;
    d.PERCENTAGE_USED = ssd[i].used;
    d.AVAILABLE_SPARE = ssd[i].spare;
    d.AVAILABLE_SPARE_THRESHOLD = ssd[i].thr;
    b_put(&b, "%s[%u,%u,%u,%u,%d]", i ? "," : "", ssd[i].warn, ssd[i].used, ssd[i].spare, ssd[i].thr, ssd_health_of(&d));
  }
  /* per-core: [prev idle, prev busy, now idle, now busy, expected-result]; includes a 32-bit counter wrap */
  const uint32_t tk[][4] = {{100, 100, 150, 150}, {100, 100, 100, 100}, {100, 100, 200, 100}, {0xFFFFFFF0u, 0, 0x10, 0}, {100, 100, 100, 200}};
  b_put(&b, "],\"core_usage\":[");
  for (size_t i = 0; i < sizeof tk / sizeof *tk; i++) {
    uint32_t p[CPU_STATE_MAX] = {0}, n[CPU_STATE_MAX] = {0}; /* [user,system,idle,nice] */
    p[CPU_STATE_IDLE] = tk[i][0];
    p[CPU_STATE_USER] = tk[i][1];
    n[CPU_STATE_IDLE] = tk[i][2];
    n[CPU_STATE_USER] = tk[i][3];
    double pct = -1;
    int ok = core_usage(p, n, &pct);
    b_put(&b, "%s[%u,%u,%u,%u,%d,%g]", i ? "," : "", tk[i][0], tk[i][1], tk[i][2], tk[i][3], ok, !ok ? -1.0 : isfinite(pct) ? pct : -2.0);
  }
  b_put(&b, "]}\n");
  write_all(line, b.n);
}

static void usage(void) {
  fputs("사용법: fleet-helper --version | --once | --stream <초>\n", stderr);
}

int main(int argc, char **argv) {
  signal(SIGPIPE, SIG_IGN);
  const char *mode = getenv("FLEET_HELPER_TEST");
  if (mode != NULL) {
    if (strcmp(mode, "no-sensors") == 0) g_mode_no_sensors = 1;
    else if (strcmp(mode, "fail-reads") == 0) g_mode_fail_reads = 1;
  }

  double interval = 0.0;
  int once = 0;
  if (argc == 2 && strcmp(argv[1], "--version") == 0) {
    printf("%s\n", FLEET_HELPER_VERSION);
    return 0;
  } else if (argc == 2 && strcmp(argv[1], "--once") == 0) {
    once = 1;
  } else if (argc == 3 && strcmp(argv[1], "--stream") == 0) {
    char *end = NULL;
    interval = strtod(argv[2], &end);
    if (end == argv[2] || *end != 0 || !isfinite(interval) || interval < 0.1 || interval > 3600.0) {
      usage();
      return 2;
    }
  } else {
    usage();
    return 2;
  }

  if (mode != NULL && strcmp(mode, "selftest") == 0) {
    selftest();
    return 0;
  }
  watch_stdout_init();
  init_all();
  print_hello();
  do_round();
  if (once) return 0;

  uint64_t step = (uint64_t)(interval * 1e9);
  uint64_t next = now_ns() + step;
  for (;;) {
    wait_until(next);
    do_round();
    next += step;
    uint64_t t = now_ns();
    if (next < t) next = t + step; /* fell behind (machine slept, stalled): do not burst */
  }
}
