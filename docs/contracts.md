# 바깥과의 약속

이 프로그램이 바깥에 내놓는 면은 넷이다: 웹 주소(화면과 명령이 쓴다), 실시간 흐름, 명령, 그리고 기기가 본체에 값을 넘기는 줄 형식.

## 공통

- 시각은 모두 1970-01-01 UTC부터의 밀리초 숫자.
- `/api/*`의 응답은 JSON(`application/json; charset=utf-8`, `Cache-Control: no-store`).
- 요청 본문은 비어 있지 않은 JSON 객체여야 한다. 상한 64KiB.
- 접근 등급: **누구나**(본체에 닿는 모든 기기) · **보기 쓰기**(누구나, 단 본문이 JSON이고 Origin이 있으면 Host와 같은 출처) · **본체만**(본체 기기 자신에서 온 요청. 아니면 403 `hub_only`).
- 오류 응답: `{"error":{"code","message","detail"}}`. `message`는 한국어. `detail`은 `confirm_required`일 때만 값이 있고 그 밖에는 `null`.

| `code` | HTTP | 뜻 |
|---|---|---|
| `bad_request` | 400 (잘못된 메서드 405, 본문 초과 413, 보기 쓰기의 본문이 JSON 아님 415, 다른 사이트에서 온 보기 쓰기 403, 예상 못 한 실패 500) | 요청이 형식에 맞지 않음 |
| `invalid_name` | 400 | 기기 이름 규칙 위반 |
| `unknown_host_name` | 400 | 본체 SSH 설정에 그 이름의 정의가 없음 |
| `duplicate` | 409 | 이미 있는 기기 |
| `duplicate_name` | 409 | 같은 이름의 내 보기가 있음 |
| `cannot_remove_self` | 409 | 본체 자신은 삭제할 수 없음 |
| `not_found` | 404 | 없는(또는 삭제된) 기기·보기·주소 |
| `hub_only` | 403 | 본체 기기 자신에서 온 요청이 아님 |
| `confirm_required` | 409 | 보관 일수를 줄이려면 확인이 필요함. `detail` = `{olderThanDays, deviceCount, oldestTs}` |

`code`는 이 표의 값만 쓴다.

## 웹 주소

| 주소 | 등급 | 요청 | 성공 응답 |
|---|---|---|---|
| `GET /` 와 정적 파일 | 누구나 | | 화면 |
| `GET /api/state` | 누구나 | | 아래 "상태 한 장" |
| `GET /api/stream` | 누구나 | | 실시간 흐름(아래) |
| `GET /api/history` | 누구나 | `device`, `series`(쉼표로 구분한 값 이름), `from`·`to`(생략 시 `to`=지금) 또는 `from` 대신 `range`(`live`·`1h`·`24h`·`7d`·`30d`), 선택 `points` | `{step, series:{이름:[[ts,avg,min,max],...]}}`. `step`은 점 간격(밀리초). 값이 없는 구간에는 점이 없다. 기록이 없는 이름은 `[]`. 삭제된 기기는 `not_found` |
| `GET /api/procs` | 누구나 | `device`, 선택 `at`(생략 시 지금) | `at`에 가장 가까운 1분 기록 `{ts,cpu,ram,gpu}`. 2분 안에 없으면 JSON `null` |
| `GET /api/warnings` | 누구나 | 선택 `since`(생략 시 지금−보관 기간) | 경고 배열. 진행 중·알 수 없음이 먼저, 그다음 해소된 것, 각각 최신순 |
| `GET /api/views` | 누구나 | | 내 보기 배열 |
| `POST /api/views` | 보기 쓰기 | 보기(`name, deviceIds, chips, mode, range, forms, layout?`) | 201 + 저장된 보기(`id`, `updatedAt` 추가) |
| `PUT /api/views/:id` | 보기 쓰기 | 보기 전체 | 200 + 보기 |
| `DELETE /api/views/:id` | 보기 쓰기 | | 200 + 지운 보기 |
| `POST /api/devices` | 본체만 | `{id}` | 201 + 기기. 삭제됐던 `id`면 되살린다 |
| `PATCH /api/devices/:id` | 본체만 | `{displayName?, color?, order?}` | 200 + 기기 |
| `DELETE /api/devices/:id` | 본체만 | | 200 + 삭제된 기기(`removedAt` 있음) |
| `POST /api/devices/:id/helper` | 본체만 | 본문 없음 | 200 `{ok, reason?, helper, message}`. 실패 시 `reason`은 `not_needed`·`unreachable`·`auth_failed`·`unsupported`·`failed`·`stopped`. 빌드·복사 때문에 몇 분 걸릴 수 있다 |
| `GET /api/host-names` | 본체만 | | `[{name, removed}]` — 본체 SSH 설정에 정의된 이름(와일드카드 제외) 중 지금 화면에 없는 것. 삭제했던 기기는 `removed:true` |
| `PUT /api/settings` | 본체만 | `{warningRules?, retentionDays?, confirmErase?}` | 200 + `{warningRules, retentionDays}`. 보관 일수를 줄이는데 `confirmErase:true`가 없으면 `confirm_required`이고 아무것도 바뀌지 않는다 |

값 이름에 쉼표가 들어 있으면 `/api/history`로 물을 수 없다.

### 상태 한 장 — `GET /api/state`

```
{
  devices:  [{id, displayName, color, order, kind, local, status, statusReason,
              helper:{state, reason, leftover}, series|null, lastSeenAt|null, spec|null, removedAt:null}],
  views:    [내 보기...],
  settings: {warningRules:[{id, target, op, threshold, sustainSec}], retentionDays},
  warnings: [열려 있는 경고(진행 중·알 수 없음)...],
  latest:   {"<기기 id>": {ts, v:{이름:숫자}, f:[이름], at:{이름:밀리초}}},
  isHubLocal: true|false,
  urls:     ["http://127.0.0.1:4780/", ...],
  now:      밀리초
}
```

- `devices`에는 삭제된 기기가 없다.
- `latest[id].v`는 값 이름마다 **마지막으로 받은 숫자**다(느린 주기 값은 대부분의 줄에 없으므로 합쳐 둔다). `f`는 **마지막 읽기가 실패한** 이름이며, 같은 이름의 숫자가 다시 올 때까지 남는다. `f`에 든 이름은 `v`에 예전 숫자가 남아 있어도 지금 값으로 그리면 안 된다(흐리게 + "읽기 실패"). `at`은 이름별 마지막 성공 시각이다.
- 기기가 `online`이 아니다가 다시 `online`이 되면 그 기기의 `latest`는 비우고 새로 시작한다. 끊기기 전 숫자가 돌아온 뒤 "지금 값"으로 보이면 안 된다.
- 기기의 저장된 값 목록에 없는 이름은 `latest`에 넣지 않는다(그것이 `측정 불가`다). 값 목록이 `null`인 기기는 한 번도 응답한 적이 없는 기기다.
- `isHubLocal`은 이 요청이 본체 전용 판정을 통과하는지다. `urls`는 본체가 듣고 있는 주소 전부(루프백이 먼저).

### 내 보기

`{id, name, deviceIds(배열 또는 "all"), chips, mode, range, forms, layout?, updatedAt}`

- `name` 1~40자, 본체 안에서 유일. `chips`는 `cpu` `gpu` `vram` `ram` `disk` `net` `fan` `temp` `power` `battery` `procs` 중에서.
- `mode`: `by-device` · `by-metric` · `compare`. `range`: `live` · `1h` · `24h` · `7d` · `30d`.
- `forms`: `{칸 이름: "line"|"meter"|"number"|"cores"}`. `layout`: `{칸 이름: {x, y, w, h}}`(12칸 격자, 없을 수 있음).
- 칸 이름: `<기기 id>:<항목 열쇠>` 또는 비교에서 `*:<항목 열쇠>`(네트워크는 `*:net:rx`, `*:net:tx`).

### 경고 한 건

`{id, deviceId, ruleId, series, state("active"|"cleared"|"unknown"), startedAt, endedAt|null, peak}`

## 실시간 흐름 — `GET /api/stream`

server-sent events. 화면은 **상태 한 장을 먼저 읽고 그다음에 연결한다**(연결 시 지난 일은 오지 않는다). 15초마다 주석 줄로 연결을 유지한다. 밀린 출력이 1MiB를 넘는 느린 연결은 본체가 끊는다.

이벤트 이름은 정확히 여섯 개이고 `data`는 JSON 한 줄이다.

| 이벤트 | 내용 |
|---|---|
| `sample` | `{deviceId, ts, v, f}` — 그 한 줄에서 읽은 값과 실패한 이름. `v`에는 본체가 계산한 사용률 값도 들어 있다 |
| `status` | `{deviceId, status, statusReason, helper, lastSeenAt}` |
| `procs` | `{deviceId, ts, cpu, ram, gpu}` |
| `warning` | 경고 한 건 전체 |
| `devices` | `{}` — 기기가 추가·삭제·수정됐거나, 기기가 종류·사양·값 목록을 새로 알렸거나, 설정이 바뀜. 받으면 상태 한 장을 다시 읽는다 |
| `views` | `{}` — 내 보기가 바뀜. 받으면 `/api/views`를 다시 읽는다 |

흐름이 끊겼다 다시 이어진 화면은 상태 한 장과 함께 실시간 구간(`/api/history`의 `live`)도 다시 받아 자기 사본에 합친다(같은 시각의 점은 바꾸고 없는 점은 만들지 않는다). 브라우저 탭이 측정 한 번 간격(2초) 이상 가려져 있다 돌아왔을 때도 같다. 본체도 받지 못한 구간만 끊긴 선으로 남는다.

`sample`만으로 자기 사본을 유지하는 화면은 상태 한 장의 `latest`와 같은 규칙(값 합치기, 실패는 같은 이름의 숫자가 올 때까지 유지, 다시 `online`이 되면 비우기)을 지켜야 한다.

## 명령 — `fleet-dash`

맥 스튜디오에서 실행한다. 기기·설정 명령은 `127.0.0.1`의 본체 전용 주소를 부르므로 웹과 같은 규칙·같은 오류를 따른다.

| 명령 | 하는 일 |
|---|---|
| `status` | 본체가 켜져 있는지, 화면을 여는 주소, 기기별 상태, 진행 중인 경고 수 |
| `device list` · `device add <id>` · `device remove <id>` | 기기 목록·추가·삭제 |
| `settings get` · `settings set <이름> <값> [--yes]` | 설정 보기·바꾸기. 이름은 `retentionDays` · `rule.<규칙 id>.threshold` · `rule.<규칙 id>.sustainSec`뿐. 보관 일수를 줄일 때는 지워질 범위를 보여 주고 멈추며 `--yes`를 붙여야 바꾼다 |
| `start` · `stop` · `restart` | 상시 실행 서비스 켜기·끄기·다시 켜기 |
| `uninstall [--purge-data]` | 서비스 등록을 풀고 접속되는 모든 맥(삭제된 기기 포함)에서 `~/.fleet-dash/`를 지운다. 못 지운 기기를 이름으로 알린다. 기록·설정은 `--purge-data`를 붙였을 때만 지운다 |

- `--port N`(명령 앞) 또는 환경 변수 `FLEET_DASH_PORT`로 본체 포트를 바꾼다. 기본 4780.
- 종료 코드: 0 성공 · 1 본체가 오류로 답함 · 2 명령을 잘못 씀 · 3 본체가 꺼져 있음 · 4 아직 설치되지 않음.
- `start|stop|restart`는 `scripts/service <명령> [인자]`를, `uninstall`은 `scripts/uninstall [인자]`를 절대 경로와 인자 배열로 실행하고 그 종료 코드를 그대로 돌려준다. `--port`로 받은 값은 환경 변수 `FLEET_DASH_PORT`로 넘어간다. 스크립트가 없거나 실행 권한이 없으면 "아직 설치되지 않았습니다"와 종료 코드 4.

## 기기 → 본체 줄 형식

수집기(기기에서 도는 측정 스크립트)와 본체는 이 형식으로만 만난다. 한 줄에 JSON 하나. 형식에 안 맞는 줄은 통째로 버린다(오류로 세되 접속은 유지).

```
{"t":"hello","proto":1,"kind":"mac"|"windows"|"unsupported","spec":{...},"series":["cpu/total/usage", ...]}
{"t":"s","v":{"cpu/total/usage":12.5,"gpu/0/usage":48},"f":["temp/cpu/celsius"]}
{"t":"p","cpu":[{"name":"...","pid":123,"cpu":88.1,"ram":123456789,"gpu":null}],"ram":[...],"gpu":[...]|null}
{"t":"spec","spec":{...}}
```

- `hello`는 접속 직후 한 번. `series`는 이 기기가 낼 수 있는 값 이름의 **전체** 목록이다(여기 없는 이름은 `측정 불가`가 된다). `proto`가 1이 아니면 버린다. `hello`보다 먼저 온 다른 줄은 버린다.
- 본체는 첫 `hello`를 30초까지 기다린다. 그 뒤부터 아래의 10초 침묵 규칙이 적용된다.
- `s`의 `v`는 이번에 읽은 값, `f`는 읽으려다 실패한 이름. 본체가 계산하는 사용률 값(`usedPct`)은 기기가 보내면 안 된다.
- 2초 주기 값(`cpu`·`gpu`·`vram`·`net`·`fan`·`temp`·`power` 전부, `ram`은 `ram/main/total`만 빼고, `disk`는 대상이 `all`인 것)은 `s` 줄마다 들어 있어야 한다. `series`에 있는데 `v`에도 `f`에도 없으면 본체가 `읽기 실패`로 친다. 느린 값(볼륨 사용량, 배터리, 켜진 시간, SSD, `ram/main/total`)은 빠져도 실패가 아니다 — 읽은 때에만 보낸다.
- `p`의 세 목록은 CPU·메모리·GPU 사용 순 상위 5개. `name`은 프로그램 이름만(인자·경로 금지). 프로그램별 GPU 값을 운영체제가 주지 않으면 `gpu`는 `null`.
- `spec`: `model`, `chip`, `cores`, `ramTotal`, `gpus`(이름과 메모리), `osName`, `osVersion`, `hostname`. 모르는 항목은 `null`.
- 10초 동안 한 줄도 내지 않으면 본체가 접속을 끊고 다시 건다. 2초 주기 값이 없는 기기라도 그 안에 줄을 내야 한다.

## 맥 보조 프로그램의 실행 약속

- `fleet-helper --version` → 버전 한 줄을 내고 끝난다.
- `fleet-helper --once` → 값 목록 줄 하나와 값 줄 하나를 내고 끝난다.
- `fleet-helper --stream <초>` → 첫 줄 `{"t":"h-hello","series":[...]}`로 낼 수 있는 값 목록을 알리고, 이후 그 간격마다 `{"t":"h","v":{값 이름:숫자,...},"f":[...]}` 한 줄씩. 값 이름은 `fan/*`, `temp/*`, `power/*`, `ssd/*`, `cpu/core<n>/usage`.
- 맥 수집기가 이 출력을 자기 `hello.series`와 `s` 줄에 합쳐 본체로 보낸다. 본체는 보조 프로그램과 직접 이야기하지 않는다.
