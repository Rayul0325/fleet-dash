# 운영

## 장소

| 장소 | 무엇 |
|---|---|
| 개발 맥(맥북)의 `~/dev/fleet-dash` | 저장소. 고치기·테스트·화면 확인·올리기를 여기서 한다 |
| 맥 스튜디오(SSH 이름 `m02`)의 `~/services/fleet-dash` | 운영 본체. 올린 내용 + `data/`(설정·기록·로그) |
| 맥 스튜디오의 `~/Library/LaunchAgents/com.rayul.fleet-dash.plist` | 상시 실행 등록 |
| 각 맥의 `~/.fleet-dash/` | 보조 프로그램(본체가 넣고 지운다) |

원격 저장소는 없다. 맥 스튜디오로 직접 복사한다.

## 처음 준비 (개발 맥)

전제: Node 22.13 이상, git, 크롬(화면 확인용), Xcode 명령줄 도구(보조 프로그램 빌드용). 설치할 패키지는 없다.

```
cd ~/dev/fleet-dash
npm test                 # 종료 코드 0, 출력의 tests 숫자가 0보다 큰지 확인
npm run dev              # 가짜 기기 여섯 대로 띄움 → http://127.0.0.1:4780/
```

`npm run dev`는 `127.0.0.1`만 열고 `data-dev/`를 쓰며 `ssh`를 띄우지 않는다. 포트를 바꾸려면 `node hub/main.js --dev --port 0`(빈 포트를 골라 시작 줄에 찍는다).

## 명령

| 명령 | 무엇 | 언제 |
|---|---|---|
| `npm test` | 전체 테스트(가짜 기기, 임시 폴더) | 고칠 때마다 |
| `CHROME=$HOME/.local/bin/chrome-headless-shell node web/qa/integrated-check.js --out <폴더> --modules` | 화면 없이 도는 크롬으로 화면 전체 확인 + 그림 저장 | 화면을 고쳤을 때 |
| `node web/qa/webkit-check.js --playwright <폴더>` | 사파리 엔진으로 주요 화면 확인. Playwright는 저장소 밖 폴더에 설치한다(방법은 파일 첫머리) | 모양이나 끌기를 크게 고쳤을 때 |
| `npm run check:live -- [--seconds 90] [--out 파일.json] [--self m03]` | 실제 기기 여섯 대 점검. 판정표 출력 | 수집기·접속 관리를 고쳤을 때만. 실제 기기에 접속하고 맥에 보조 프로그램을 넣는다 |
| `scripts/deploy --dry-run` | 맥 스튜디오에서 실행될 단계와 스크립트를 보여 주기만 함 | 올리기 전 |
| `scripts/deploy` | 맥 스튜디오로 올리기 | 아래 "올리기" |
| `scripts/deploy --rollback` | 바로 전 버전으로 되돌리기 | 올린 뒤 문제가 있을 때 |

본체 실행 옵션: `node hub/main.js [--dev] [--port N] [--data-dir 폴더] [--self 기기id]`. `--self`는 설정 파일을 처음 만들 때만 쓰인다(기본 `m02`).

## 올리기

1. 고친 내용을 커밋한다. **커밋이 먼저다** — 커밋되지 않은 변경(추적되지 않는 파일 포함)이 있으면 `scripts/deploy`가 거절한다.
2. `npm test`가 통과하는지 본다(개발 맥에서. 맥 스튜디오에서 돌리지 않는다).
3. `scripts/deploy`. 하는 일: 맥 스튜디오 점검(Node 버전, 대상 폴더, 포트) → 커밋된 파일을 `~/services/fleet-dash.incoming`으로 보냄 → 서비스 멈춤 → `data`·`data-dev`를 뺀 전부를 새 것으로 바꾸고 예전 것은 `~/services/fleet-dash.previous`에 한 벌 남김 → 서비스 등록·시작 → 응답할 때까지 기다림(최대 90초).
4. **다른 기기에서** 실제 주소를 불러 확인한다. 이것이 끝나야 올리기가 끝난 것이다.
   ```
   curl -s -o /dev/null -w '%{http_code}\n' http://<맥 스튜디오 테일스케일 주소>:4780/api/state      # 200
   curl -s http://<맥 스튜디오 테일스케일 주소>:4780/api/state | python3 -c 'import json,sys; print([d["id"] for d in json.load(sys.stdin)["devices"]])'
   ```
   주소는 `ssh m02 '~/services/fleet-dash/scripts/fleet-dash status'`의 "화면을 여는 주소"에 나온다.
5. 문제가 있으면 `scripts/deploy --rollback`.

올린 직후 첫 접속에서 본체가 맥 스튜디오에서 보조 프로그램을 다시 빌드한다(빌드 결과는 저장소에 없어서 바꿔 넣을 때 사라진다). 몇 초 걸리고, 그동안 맥의 팬·온도 칸이 비어 있다.

## 맥 스튜디오에서

맥 스튜디오의 비대화형 SSH와 서비스 환경에는 PATH에 `node`가 없다. 그래서 `bin/fleet-dash`가 아니라 `scripts/fleet-dash`를 부른다.

```
ssh m02 '~/services/fleet-dash/scripts/fleet-dash status'            # 켜져 있는지, 여는 주소, 기기별 상태
ssh m02 '~/services/fleet-dash/scripts/fleet-dash device add <이름>'   # 이름 = 맥 스튜디오 SSH 설정의 접속 이름
ssh m02 '~/services/fleet-dash/scripts/fleet-dash restart'
ssh m02 '~/services/fleet-dash/scripts/service status'               # 0 정상 · 1 등록 안 됨 · 3 등록됐지만 안 돎 · 4 돌지만 응답 없음 · 5 다른 포트로 등록됨
```

- 다른 기기에서 설정 화면을 고치려면: `ssh -L 4780:127.0.0.1:4780 m02`를 열어 둔 채 `http://localhost:4780/#settings=1`.
- 맥 스튜디오를 재부팅하면 누군가 로그인해야 본체가 뜬다(자동 로그인이 꺼져 있다). 로그인한 사람이 없는 동안에는 `scripts/deploy`와 `scripts/service install`도 서비스 등록 단계에서 실패한다 — 먼저 맥 스튜디오에 로그인한다. 로그인 직후 테일스케일이 본체보다 늦게 켜져도 30초 안팎이면 본체가 그 주소를 스스로 연다.
- 새 기기를 추가했는데 `접속 거부 · 처음 보는 기기`로 나오면 맥 스튜디오에서 그 기기에 한 번 직접 `ssh <이름>`으로 접속해 호스트 키를 확인해 준다. 본체는 자동으로 받아들이지 않는다.
- 맥 스튜디오에서 `lsof`를 쓰지 않는다(멈춘 채 죽지 않는다). 포트 확인은 `nc -z -G 2 127.0.0.1 4780`.

## 환경 값

| 이름 | 쓰는 곳 | 뜻 | 기본 |
|---|---|---|---|
| `FLEET_DASH_PORT` | 명령, 서비스 스크립트 | 본체 포트. 서비스에 다른 값을 주고 `install`하면 그 포트로 다시 등록한다 | 4780 |
| `FLEET_DASH_LABEL` | 서비스·지우기 스크립트 | 서비스 이름. 다른 이름을 주면 운영과 따로 도는 연습용 서비스가 된다 | `com.rayul.fleet-dash` |
| `FLEET_DASH_HUB_ARGS` | 서비스 등록 때 | 본체에 넘길 옵션(`--dev`, `--data-dir 폴더`, `--self id`) | 없음 |
| `FLEET_DASH_NODE` | 스크립트 전부 | 쓸 Node의 경로. 없으면 PATH → `~/.nodejs/bin/node` → 흔한 위치 순으로 찾는다 | 없음 |

설정 파일로 따로 둔 환경 값은 없다. 경고 기준과 보관 일수는 `data/settings.json`에 있고 명령이나 설정 화면으로 바꾼다(파일을 직접 고치지 않는다 — 형식이 틀리면 본체가 시작하지 않는다).

## 로그와 상태 보기

- `~/services/fleet-dash/data/hub.log` — 본체의 사건 기록(한 줄에 JSON 하나, 2MiB에서 `hub.log.1`로 넘김).
- `~/services/fleet-dash/data/launchd.log` — 서비스가 받아 적은 본체의 표준 출력(시작 안내, 예상 못 한 오류). 서비스를 켤 때 1MiB를 넘었으면 `launchd.log.1`로 넘기고, 본체가 시작할 때도 같은 크기를 넘었으면 앞부분을 `launchd.log.1`에 복사한 뒤 이 파일을 제자리에서 비우고 끝의 16KiB(마지막 몇 줄)만 남김(서비스가 이 파일을 열어 둔 채라 이름을 바꾸면 소용이 없다. 시작하자마자 죽고 10초마다 다시 뜨는 경우에도 파일이 무한히 커지지 않게 하려는 것).
- 본체가 안 뜰 때 볼 순서: `scripts/service status`의 종료 코드 → `launchd.log` 끝 → `hub.log`의 `start_failed`.

## 전부 지우기

```
ssh m02 '~/services/fleet-dash/scripts/fleet-dash uninstall'                 # 서비스 해제 + 모든 맥의 ~/.fleet-dash/ 삭제. 기록·설정은 남음
ssh -t m02 '~/services/fleet-dash/scripts/fleet-dash uninstall --purge-data' # 기록·설정까지. 무엇이 지워지는지 보여 주고 묻는다(터미널 없이 돌리면 --yes 필요)
```

접속이 안 돼 못 지운 맥은 이름으로 알려 주고 종료 코드가 1이다. 그 맥을 켠 뒤 한 번 더 돌린다. 못 지운 맥이 남아 있는 동안에는 `--purge-data`를 줘도 기록·설정을 지우지 않는다. 프로그램 폴더는 지우지 않고 지우는 명령 한 줄을 마지막에 알려 준다.

## 기록 옮기기·백업

본체를 다른 맥으로 옮기는 절차는 없다. `data/` 폴더를 통째로 복사해 두면 백업이 되지만, 복사는 본체를 끈 상태(`fleet-dash stop`)에서 한다.
