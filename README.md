# 웸반야마 3-way 지급검수

팀이름: 웸반야마

공급사에 대금을 지급하기 전에 **발주서 · 입고 확인서 · 청구서** 세 서류를 맞춰 보는 일(3-way 매칭)을 AI가 1차로 처리하는 웹 서비스입니다.
서류를 올리면 Upstage Studio 워크플로우(웸반야마 3-way 매칭, 설정 #1)가 서류를 나누고, 품목마다 수량과 단가를 대조해 **지급승인 / 지급보류 / 검토필요**로 판정합니다.
담당자는 그 결과로 바로 다음 일을 하면 됩니다. 승인 건은 전표 등록, 보류 건은 공급사 정정 요청, 검토 건은 원본 확인입니다.

---

## 1. 배포 (Vercel + Supabase)

### ① Supabase (5분)
1. [supabase.com](https://supabase.com)에서 새 프로젝트를 만듭니다. Region은 **Northeast Asia (Seoul)** 를 고릅니다.
2. 왼쪽 **SQL Editor**에 `supabase/schema.sql` 내용을 붙여 넣고 **Run**을 누릅니다. `cases` 테이블과 비공개 버킷 `wembanyama`가 생깁니다.
3. **Project Settings → API**에서 두 값을 복사해 둡니다.
   - Project URL → `SUPABASE_URL`
   - `service_role` 키(새 화면에서는 Secret key `sb_secret_…`) → `SUPABASE_SERVICE_ROLE_KEY`
   - anon/publishable 키는 쓰지 않습니다. service_role 키는 서버 환경변수에만 넣고, 브라우저나 GitHub에 올리지 않습니다.

### ② Vercel
1. 이 폴더(`wembanyama-app`)를 GitHub에 올리고 Vercel에서 **Add New → Project**로 가져옵니다. Framework Preset은 **Other**, Root Directory는 이 폴더입니다.
   CLI를 쓰면: `npm i -g vercel` → 이 폴더에서 `vercel` → `vercel --prod`.
2. **Settings → Environment Variables**에 아래 값을 넣고 다시 배포(Redeploy)합니다.

| 이름 | 값 |
|---|---|
| `UPSTAGE_API_KEY` | Upstage API 키 |
| `UPSTAGE_PROJECT_ID` | `proj_8HUnEaqqAk9pvRNemsysjF` |
| `AGENT_ID` | `agt_X3ifuj52zeb9rBJddXTxDC` |
| `CONFIG_ID` | `1` |
| `SUPABASE_URL` | ①에서 복사한 Project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | ①에서 복사한 service_role 키 |

3. 배포 주소에서 `/api/status`를 열어 `"api_ready": true, "storage_ready": true`가 보이면 준비가 끝났습니다. 화면 오른쪽 위에는 `AI 연결됨 · 워크플로우 설정 #1`이 보입니다.

### 로컬에서 실행 (개발용)
```bash
cp .env.example .env      # 위 표의 값을 채웁니다
python3 dev.py            # http://127.0.0.1:8000 (Mac: 실행하기.command 더블클릭)
```
로컬도 같은 Supabase를 쓰므로 배포본과 검수함이 같습니다.

## 2. 쓰는 법

1. **서류 올리기**
   - **+ 서류 올리기**를 누르고 PDF나 휴대폰 사진(JPG/PNG)을 끌어다 놓습니다.
   - 한 거래의 서류가 파일 여러 개로 나뉘어 있으면 **한 거래로 묶어 검수**를 고릅니다. 위 목록 순서대로 PDF 하나로 합쳐 보냅니다.
   - 파일 하나에 거래 한 건이 다 들어 있는 파일이 여러 개라면(지급일에 몰아서 처리하는 경우) **파일마다 따로 검수**를 고릅니다. 3건씩 동시에 검수합니다.
2. **AI 검수 (건당 30~60초)**
   - 진행 화면에 7단계가 보입니다: 서류 읽기 → 서류 나누기 → 값 뽑기 → 품목 짝짓기 → 서류 완비성 검사 → 지급 판정 → 후속 문서 작성.
   - 다른 건을 봐도 검수는 계속됩니다. 단, 검수가 끝날 때까지 **이 사이트 탭 하나는 열어 두세요** (서버리스라 화면이 진행을 요청합니다).
3. **결과 보고 다음 업무**
   - **지급승인**: 전표 정보(공급가액 · 세액 · 합계 · 지급예정일)를 확인하고 **지급 확정**을 누릅니다. 전표 요약 복사나 CSV 내려받기도 됩니다.
   - **지급보류**: 다른 품목이 빨간 숫자로 표시되고 공급사 정정 요청 메일이 작성되어 있습니다. 받는 사람을 넣고 **메일 앱에서 열기**를 누른 뒤 **지급 보류 확정**을 누릅니다. 수정 서류가 오면 **서류 바꿔 다시 검수**를 누릅니다.
   - **검토필요**: AI가 확신하지 못해 넘긴 건입니다. 확인 항목을 왼쪽 원본과 하나씩 대조해 모두 체크하고, 확인한 내용을 메모로 남긴 뒤 지급 확정이나 보류를 누릅니다.
4. **검수함**
   - 모든 건의 상태를 한눈에 봅니다: 담당자 확인 대기, 지급 확정, 지급 보류, 오류.
   - 여러 건을 체크해 **지급전표 CSV**로 내려받으면 엑셀이나 ERP 업로드에 쓸 수 있습니다.

AI 판정은 1차 검토입니다. 어떤 판정이든 담당자가 버튼을 눌러야 처리가 끝납니다. AI와 다르게 처리하면 사유 메모가 필수이고, 모든 처리는 **처리 이력**에 남습니다.

## 3. 데이터

- 건 정보와 처리 이력은 Supabase `cases` 테이블에, 올린 서류는 Storage 버킷 `wembanyama`에 저장됩니다.
- 서류 파일은 브라우저가 Supabase로 바로 올립니다. Vercel은 한 요청에 4.5MB까지만 받기 때문입니다. 원본 보기도 Supabase 서명 링크(1시간 유효)로 엽니다.
- 서버리스라 백그라운드 작업자가 없습니다. 화면이 2초마다 `POST /api/advance`를 부르면, 서버가 대기 건을 Upstage로 보내고(동시에 3건까지) 실행 중인 건의 상태를 확인합니다. 탭을 여러 개 열어도 같은 건을 두 번 보내지 않습니다.
- 업로드 중에 끊긴 건은 2분 30초 뒤 자동으로 다시 보냅니다.
- 전부 지우려면 Supabase SQL Editor에서 `delete from cases;`를 실행하고 Storage 버킷을 비웁니다.
- 서류는 Supabase와 Upstage로만 갑니다. 키는 서버 환경변수에만 있고 브라우저로는 보내지 않습니다.

## 4. 문제가 생기면

| 증상 | 해결 |
|---|---|
| `저장소 연결 안 됨` | Vercel 환경변수에 `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`를 넣고 Redeploy합니다. |
| `AI 연결 안 됨` | Vercel 환경변수에 `UPSTAGE_API_KEY`를 넣고 Redeploy합니다. |
| `Supabase 오류 404 … relation "public.cases" does not exist` | `supabase/schema.sql`을 SQL Editor에서 실행하지 않았습니다. |
| `서류 저장 실패 (400/404)` | 버킷 `wembanyama`가 없습니다. `schema.sql`을 다시 실행합니다. |
| `Supabase 오류 401` | anon 키를 넣었습니다. service_role(secret) 키로 바꿉니다. |
| 오류: API 키가 올바르지 않습니다 | 키를 다시 복사합니다. 앞뒤에 공백이나 따옴표가 없어야 합니다. |
| 오류: 워크플로우를 찾지 못했습니다 | `AGENT_ID`, `CONFIG_ID`를 Studio의 코드 화면 값과 맞춥니다. |
| 검수 중에서 멈춤 | 사이트 탭이 열려 있어야 진행됩니다. 탭을 열면 이어서 진행합니다. |
| 판정 결과를 찾지 못했습니다 | 건 화면의 **처리 로그**로 원본 응답을 확인합니다. |
| 배포 시 `maxDuration` 오류 | `vercel.json`의 `maxDuration`을 계정 한도 안으로 줄입니다. |

## 5. 데모 영상 (최대 3분, "문서 넣고 결과를 쓰는 장면")

`데모용_서류` 폴더에 최종 제출 세트 10개와, set01을 서류별로 나눈 `A01_발주서/입고확인서/청구서.pdf`가 들어 있습니다.
AI가 기다리는 구간은 편집으로 잘라 냅니다.

| 시간 | 장면 | 보여 줄 것 (평가 항목) |
|---|---|---|
| 0:00–0:15 | 빈 검수함 | "지급 담당자가 세 서류를 손으로 맞춰 보던 일" (문제 정의) |
| 0:15–0:45 | A01 서류 3개를 올리고 **한 거래로 묶어 검수** → 7단계 진행 → **지급승인** (표기 차이) | 사람이 하던 순서를 단계로 옮김 (워크플로우 기획), 지급 확정과 전표 CSV (서비스 완성도) |
| 0:45–1:25 | set04 → **지급보류** (초과 청구 288/360 빨간 숫자) → 정정 요청 메일 열기 → 보류 확정 | 결과로 바로 다음 일 (서비스 완성도) |
| 1:25–2:05 | set09 → **검토필요** (`✗ 입고 확인서 없음`, 서류 완비성 RED) → 체크리스트를 다 체크해야 버튼이 켜짐 → 메모 후 보류 | 서류 누락 · 애매한 판단을 사람에게 넘김 (신뢰성 설계) |
| 2:05–2:40 | set01~10을 **파일마다 따로 검수**로 한 번에 → 검수함에 판정이 차오름 → 담당자 확인 대기 n건 | 사람은 예외만 보면 됨 (문제 정의: 무엇이 줄어드는가) |
| 2:40–3:00 | 승인 건 선택 → 지급전표 CSV → 엑셀에서 열기 | 결과물이 실제 업무로 이어짐 |

녹화 전에 A01 3개 파일 장면을 한 번 실행해 보세요. 실제 API에서 묶음 검수가 잘 되는지 미리 확인하기 위해서입니다.

## 6. 구성

```
api/index.py          Vercel 서버리스 함수: 모든 /api/* (Upstage 호출, Supabase 저장, 판정 정리, CSV)
public/               화면 (index.html · app.js · style.css) — Vercel이 그대로 내보냄
dev.py                로컬 개발 서버 (api/index.py 재사용 + public/ 제공)
vercel.json           서울 리전(icn1), 함수 시간 60초, /api/* → api/index.py
supabase/schema.sql   cases 테이블 + Storage 버킷
.env.example          환경변수 예시
```

| API | 하는 일 |
|---|---|
| `GET /api/status` | AI · 저장소 연결 상태 |
| `GET /api/cases` | 검수함 목록 |
| `GET /api/cases/{id}` | 건 상세 |
| `POST /api/cases` → `POST /api/cases/{id}/files?name=&size=` (업로드 주소 받음 → 브라우저가 Supabase에 PUT) → `POST /api/cases/{id}/submit` | 접수 → 서류 올리기 → 검수 대기열 |
| `POST /api/advance` | 대기 건 시작 + 실행 중 건 상태 확인 (화면이 2초마다 부름) |
| `GET /api/cases/{id}/file/{n}` | 원본 서류 (Supabase 서명 링크로 이동) |
| `GET /api/cases/{id}/raw` | 처리 로그 (Upstage 원본 응답) |
| `POST /api/cases/{id}/review` · `/unreview` | 담당자 최종 처리 `{action: "지급 확정" \| "지급 보류", memo}` · 취소 |
| `POST /api/cases/{id}/rerun` | 다시 검수 |
| `POST /api/cases/{id}/event` | 메일 열기 · 복사 같은 후속 업무 기록 |
| `DELETE /api/cases/{id}` | 삭제 |
| `GET /api/export/vouchers.csv?ids=` | 지급전표 CSV |
