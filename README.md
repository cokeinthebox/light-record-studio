# 빛의 기록 Studio

OpenAI **GPT Image**를 중심으로 Google **Nano Banana**, fal.ai의 **FLUX·Seedream·Qwen Image** 등 여러 이미지 모델을 한 화면에서 쓰는 Windows 데스크톱 앱입니다. 본인 API 키만 넣으면 바로 사용할 수 있습니다.

## 지원 모델

| 서비스 | 필요한 키 | 모델 |
| --- | --- | --- |
| OpenAI | `sk-…` ([발급](https://platform.openai.com/api-keys)) | GPT Image 2.6 Sunburst·Flare, 2.5 Sunburst·Flare, GPT Image 2 (키로 쓸 수 있는 것만 자동 표시) |
| Google Gemini | `AIza…` ([AI Studio](https://aistudio.google.com/apikey)) | Nano Banana 2.1, Nano Banana 2, 2 Lite, Pro |
| fal.ai | fal 키 ([발급](https://fal.ai/dashboard/keys)) | 처음 연결 시 Nano Banana 2, Seedream 5.5, FLUX.2 Pro, Qwen Image 3을 추가하고, 설정에서 fal의 텍스트→이미지 모델을 검색해 더 넣을 수 있습니다 |

키는 설정 화면에서 서비스별로 넣습니다. 모델이 받지 않는 옵션(예: 기획 깊이는 GPT Image 2.6 전용, 배경 투명은 OpenAI 전용)은 흐리게 표시되고 요청에서 빠집니다. Google 모델의 품질은 해상도로 바뀝니다(Low·Medium = 1K, High = 2K). 상단 **API 잔액**은 OpenAI 잔액만 추적하고, Google·fal 사용액은 잔액 팝업에 따로 보여줍니다.

## 설치

1. [Releases](../../releases)에서 최신 `Light-Record-Studio-win-x64.zip`을 내려받아 원하는 폴더에 압축을 풉니다.
2. `Light Record Studio.exe`를 실행합니다. 코드 서명이 없어 Windows SmartScreen 경고가 뜨면 **추가 정보 → 실행**을 누릅니다.
3. **설정**에서 OpenAI API 키(`sk-proj-…`)를 붙여넣고 저장합니다. 키는 Windows 보안 저장소(safeStorage)로 암호화되며 화면에 다시 표시되지 않습니다.

API 키는 [OpenAI Platform → API keys](https://platform.openai.com/api-keys)에서 만들 수 있고, 조직 인증과 크레딧 충전이 되어 있어야 GPT Image 모델을 쓸 수 있습니다.

## 두 가지 생성 방식

| 화면 | 용도 |
| --- | --- |
| **직접 입력** | 프롬프트를 직접 쓰고 1~4장을 바로 생성합니다. 모델, 비율, 품질, 기획 깊이(complexity), 형식, 배경을 고를 수 있습니다. `Ctrl+Enter`로 생성. |
| **MD 일괄** | 프롬프트가 여러 개 든 MD 파일을 끌어 놓으면 한 장씩 순서대로 생성합니다. 같은 화면에서 일괄 생성 설정을 따로 고를 수 있고, 이미 만든 프롬프트는 건너뛰어 중복 과금을 막습니다. 중간에 취소하거나 끊긴 파일은 **남은 N개 이어서 만들기**로 이어갈 수 있습니다. |

MD 형식은 [`examples/sample-prompts.md`](examples/sample-prompts.md)를 참고하세요. `### 001. 제목` 다음에 ```` ```text ```` 블록으로 프롬프트를 적으면 됩니다. 파일당 4MB, 최대 1,000개까지 읽습니다.

## API 잔액 표시

OpenAI는 일반 API 키로 잔액(Credit balance)을 조회하는 API를 제공하지 않습니다. 그래서 이 앱은 다음 방식으로 남은 잔액을 보여줍니다.

1. 상단 **API 잔액 입력**을 눌러 [결제 페이지](https://platform.openai.com/settings/organization/billing/overview)의 Credit balance를 한 번 입력합니다.
2. 이후 생성할 때마다 응답에 담긴 실제 사용 토큰 × 2.6 단가로 비용을 계산해 차감합니다.
3. 상단에 **남은 금액**과 현재 설정으로 **생성 가능한 장수**를 함께 표시하고, 기준 금액 아래로 내려가면 경고합니다.

조직 관리자 키(`sk-admin-…`, `api.usage.read` 권한)를 추가로 넣으면 OpenAI Costs API로 다른 앱에서 쓴 금액까지 10분마다 반영합니다.

### 단가 (100만 토큰당 USD, Sunburst·Flare 동일)
텍스트 입력 5 · 캐시 텍스트 1.25 · 이미지 입력 8 · 캐시 이미지 2 · 이미지 출력 30

## 저장 위치

기본 저장 폴더는 `사진\빛의 기록 Studio`이며 설정에서 바꿀 수 있습니다. 원본은 `images/originals`, 미리보기는 `thumbs`에 저장됩니다. 앱 설정은 `%APPDATA%\Light Record Studio\settings.json`에 있습니다.

`references/` 폴더(소스 실행 시)나 MD 일괄로 불러온 프롬프트는 **직접 입력 → 프롬프트** 목록에서 다시 불러올 수 있습니다.

## 소스에서 실행·빌드

Node.js 20 이상이 필요합니다.

```powershell
npm install
npm start          # 실행
npm test           # 엔진 테스트 (실제 API를 호출하지 않습니다)
npm run build      # release/win-unpacked 에 실행 파일 생성
```

## 크레딧
- 폰트: [Pretendard](https://github.com/orioncactus/pretendard) (SIL Open Font License 1.1, `src/renderer/fonts/LICENSE-Pretendard.txt`)
