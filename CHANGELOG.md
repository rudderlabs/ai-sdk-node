# Changelog

## Unreleased

- SDK-7022: Mastra counts each retried, fallback and interrupted model request. Retried attempts are now counted as failed calls, with their exact error type on Mastra 1.85+, and `api_error` before 1.85 when the retried step carries no error. Fallback-model attempts count as failed calls under their own model, and a request a queued signal interrupts counts as `cancelled`. Usage and cost stay on the request that answered.

- SDK-7218: MCP request events send `mcp_session_id` only when the transport issued the session ID (as is), or, on a stateless server, when the client's `Mcp-Session-Id` header is a UUID or 32 hex digits (trimmed, not all zeros); any other header value is no longer sent (the app-supplied `sessionId` of `trackMcpEventSubscription` is sent as given). Call positions and elicitation state still use the header in-process. On the 2026-07-28 protocol `mcp_session_id` is absent unless the client sends such a header.

- SDK-6943: MCP events drop a client-supplied `_meta` `interaction_id` or `trace_id` that is not a UUID or 32 hex digits (the server mints its own `interaction_id`; send a UUID or 32-hex ID to join a client's interaction to the server's events), mask `client_name` and `client_title` with the built-in rules, send `caller_model` as `unknown` when the built-in rules would change it, withhold `client_name`, `client_title`, `error_message`, `call_reason`, `capability_detail` and `feedback_text` when their cut leaves a pattern, withhold `call_reason`, `capability_detail` and `feedback_text` that still match a built-in rule even with redaction off, and omit a `client_version` that does not match the version pattern or that the built-in masking would change (an IP, SSN, card number or phone).

- SDK-6791: keep client-controlled text out of MCP events: tool, prompt, argument and capability names and protocol versions are registered or known values, else `unknown`; request IDs are integers, `sha256:` hashes or `unknown`, and `7` and `"7"` stay distinct; declared-event callback properties are cleaned and `request_id` is the request's; client labels are cleaned; counters, remembered clients, connection clients and pending continuations (which expire after an hour) are keyed by raw account, user and session.

- Release AI events spec v0.4.0 with the v0.4 server schema and conformance fixture; the migration checker accepts 0.3.0 and 0.4.0 captures. The client schema remains v0.2.
- SDK-5989: explicit one-shot interactions and web/mobile client events for prompts, suggestions, feedback, exports, conversation/agent controls, limits and declared tools.
- SDK-5990: server fields for blocked answers, denied tools, confidence, credits, per-call timing and purpose, versions, MCP results, compaction and context-limit errors.
- SDK-5992: per-event sampling with stable interaction draws and `sample_rate` on kept events; answers remain unsampled by default.
- SDK-5991: repeated pause/resume segments, JSON snapshot restoration and optional `ai_task_started` for new background runs.

## [0.24.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.23.0...v0.24.0) (2026-12-28)


### Features

* **openai-agents:** support 0.25, drop run-span token totals [SDK-7875] ([#256](https://github.com/rudderlabs/ai-sdk-node/issues/256)) ([7c61846](https://github.com/rudderlabs/ai-sdk-node/commit/7c61846772e2e40b0689c766ed625604bb1aa1eb))

## [0.23.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.22.0...v0.23.0) (2026-12-24)


### Features

* **core:** read an open interaction's usage and cost [SDK-7854] ([#255](https://github.com/rudderlabs/ai-sdk-node/issues/255)) ([c3fd764](https://github.com/rudderlabs/ai-sdk-node/commit/c3fd764ede3d150cb6f3c4f20bc0e90802017b4e))


### Miscellaneous

* **deps:** bump axios and es-toolkit for security advisories ([#253](https://github.com/rudderlabs/ai-sdk-node/issues/253)) ([448c43f](https://github.com/rudderlabs/ai-sdk-node/commit/448c43f128262987c9e39ed54b4713fd2d27b3bb))

## [0.22.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.21.1...v0.22.0) (2026-12-21)


### Features

* **mcp:** send the tool a run tool dispatched to [SDK-7787] ([#249](https://github.com/rudderlabs/ai-sdk-node/issues/249)) ([22d23d6](https://github.com/rudderlabs/ai-sdk-node/commit/22d23d6488ae4cceb49dfa7f94f863bee7fca254))


### Miscellaneous

* pass latest peers on adk 2.7 and openai 7.80 [SDK-7768, SDK-7791] ([#250](https://github.com/rudderlabs/ai-sdk-node/issues/250)) ([b35da4f](https://github.com/rudderlabs/ai-sdk-node/commit/b35da4ff4ed76fb439ecbae6e588bad51c44f12e))
* stop installing husky hooks on install ([#247](https://github.com/rudderlabs/ai-sdk-node/issues/247)) ([743ce5f](https://github.com/rudderlabs/ai-sdk-node/commit/743ce5f47f9d09e83cdd831cc0827eb68fdf7a36))

## [0.21.1](https://github.com/rudderlabs/ai-sdk-node/compare/v0.21.0...v0.21.1) (2026-12-17)


### Documentation

* add private vulnerability reporting to SECURITY.md [SDK-7643] ([#245](https://github.com/rudderlabs/ai-sdk-node/issues/245)) ([b5bc812](https://github.com/rudderlabs/ai-sdk-node/commit/b5bc81254002008280692cc359dcc9b108487a3e))
* **readme:** say which AI events the app reports [SDK-7720] ([#243](https://github.com/rudderlabs/ai-sdk-node/issues/243)) ([4733c56](https://github.com/rudderlabs/ai-sdk-node/commit/4733c56edc0e7fd9aee351e6f163cbc374fbdc19))

## [0.21.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.20.0...v0.21.0) (2026-12-15)


### Features

* **pricing:** let registered prices win over a reported cost [SDK-7695] ([#239](https://github.com/rudderlabs/ai-sdk-node/issues/239)) ([84099ce](https://github.com/rudderlabs/ai-sdk-node/commit/84099ce0ab2398bfd9cd21894414562f89f78c63))


### Miscellaneous

* align publish jobs and verify each release [SDK-7637, SDK-7638] ([#231](https://github.com/rudderlabs/ai-sdk-node/issues/231)) ([06a3ab8](https://github.com/rudderlabs/ai-sdk-node/commit/06a3ab8f1fcca1f57f0d11de3ea20b37bc1e3705))


### Documentation

* note that tool-rule properties send the report-time copy ([#242](https://github.com/rudderlabs/ai-sdk-node/issues/242)) ([e164e23](https://github.com/rudderlabs/ai-sdk-node/commit/e164e23d83b9ffbea01f9ae4e199862d8a1cbbc2))

## [0.20.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.19.2...v0.20.0) (2026-12-15)


### Features

* **mcp:** derive mcp_session_id for requests with no session [SDK-7667] ([#226](https://github.com/rudderlabs/ai-sdk-node/issues/226)) ([b5445be](https://github.com/rudderlabs/ai-sdk-node/commit/b5445bef05688705bce86f831e1855edc036e8f7))
* **mcp:** send requested field names on mcp_elicitation_completed [SDK-7662] ([#224](https://github.com/rudderlabs/ai-sdk-node/issues/224)) ([de980b0](https://github.com/rudderlabs/ai-sdk-node/commit/de980b0962f12568c552111282e452e293f32065))
* **pricing:** let apps turn off default prices [SDK-7666] ([#236](https://github.com/rudderlabs/ai-sdk-node/issues/236)) ([671e79b](https://github.com/rudderlabs/ai-sdk-node/commit/671e79b4a4a3976633354bf5146ef68e1fa735e4))
* **pricing:** ship a default model price table [SDK-7666] ([#228](https://github.com/rudderlabs/ai-sdk-node/issues/228)) ([1ae3984](https://github.com/rudderlabs/ai-sdk-node/commit/1ae39844102b9b1aff1cf736bb66c5e5487668af))
* **spec:** check mcp_session_id against its source [SDK-7668] ([#235](https://github.com/rudderlabs/ai-sdk-node/issues/235)) ([7a07a2b](https://github.com/rudderlabs/ai-sdk-node/commit/7a07a2b0a12960fe507887315dce0c58958db18c))


### Bug Fixes

* **credits:** price a merged twin call once [SDK-7666] ([#237](https://github.com/rudderlabs/ai-sdk-node/issues/237)) ([75e2699](https://github.com/rudderlabs/ai-sdk-node/commit/75e269987d21beab376391ad024352d7d17cdeed))
* **mcp:** leave out a blank OAuth client ID from identify [SDK-7671] ([#234](https://github.com/rudderlabs/ai-sdk-node/issues/234)) ([f9ff6ca](https://github.com/rudderlabs/ai-sdk-node/commit/f9ff6cafc90ab57fecf1bf2afb7d9c2358b61cdd))
* **mcp:** send one mcp_client_seen per client with async identify [SDK-7224] ([#230](https://github.com/rudderlabs/ai-sdk-node/issues/230)) ([0f20314](https://github.com/rudderlabs/ai-sdk-node/commit/0f203145af9e46a45225a28fa44d87161d7f3258))
* **mcp:** time inactivity sessions from request arrival [SDK-7669] ([#233](https://github.com/rudderlabs/ai-sdk-node/issues/233)) ([13e7272](https://github.com/rudderlabs/ai-sdk-node/commit/13e72721a22d139bf58a992659640aba9df275ea))
* **tracing:** finish and gate Anthropic SDK spans [SDK-7558] ([#232](https://github.com/rudderlabs/ai-sdk-node/issues/232)) ([1bae07f](https://github.com/rudderlabs/ai-sdk-node/commit/1bae07f3e90a3c1d24990eda09257c934482cc78))


### Miscellaneous

* align security scans and repo docs [SDK-7635, SDK-7636, SDK-7642] ([#229](https://github.com/rudderlabs/ai-sdk-node/issues/229)) ([38fbe79](https://github.com/rudderlabs/ai-sdk-node/commit/38fbe799bc4a79bc47168cb97665d358ef01496d))
* **mcp:** pin the agent-text trim for separators and Unicode spaces [SDK-6936] ([#227](https://github.com/rudderlabs/ai-sdk-node/issues/227)) ([b3c899c](https://github.com/rudderlabs/ai-sdk-node/commit/b3c899c428d3b32ef25405c710100f7eea0567cf))

## [0.19.2](https://github.com/rudderlabs/ai-sdk-node/compare/v0.19.1...v0.19.2) (2026-12-14)


### Bug Fixes

* **core:** mask bare Groq, xAI and Hugging Face API keys [SDK-7658] ([#222](https://github.com/rudderlabs/ai-sdk-node/issues/222)) ([06256ef](https://github.com/rudderlabs/ai-sdk-node/commit/06256ef6607b111ffc4c15271c1970d8d7badea1))

## [0.19.1](https://github.com/rudderlabs/ai-sdk-node/compare/v0.19.0...v0.19.1) (2026-12-11)


### Bug Fixes

* **google-adk:** count AgentTool runs once on ADK 2.6 [SDK-7646] ([#220](https://github.com/rudderlabs/ai-sdk-node/issues/220)) ([09ab95f](https://github.com/rudderlabs/ai-sdk-node/commit/09ab95f63a74d7f96dc5b4e99668e49ca06f73ea))


### Miscellaneous

* add a CI passed summary job [SDK-7587] ([#218](https://github.com/rudderlabs/ai-sdk-node/issues/218)) ([9a42d2b](https://github.com/rudderlabs/ai-sdk-node/commit/9a42d2ba0082172d1ebe2fa03f54cc33d234b32f))
* post release results to Slack [SDK-7644] ([#219](https://github.com/rudderlabs/ai-sdk-node/issues/219)) ([2c0718c](https://github.com/rudderlabs/ai-sdk-node/commit/2c0718c7add26ba619df471b4810e2762739f4fe))
* scope CODEOWNERS to .github [SDK-7587] ([#216](https://github.com/rudderlabs/ai-sdk-node/issues/216)) ([ced35c0](https://github.com/rudderlabs/ai-sdk-node/commit/ced35c055df8daa262c0e8e5bd34fe978edeb1d5))

## [0.19.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.18.1...v0.19.0) (2026-12-10)


### Features

* support the latest provider releases and lower peer minimums [SDK-7548] ([#201](https://github.com/rudderlabs/ai-sdk-node/issues/201)) ([5907137](https://github.com/rudderlabs/ai-sdk-node/commit/59071379edf25ac036503a66d5b7da9e0165cd07))


### Bug Fixes

* bound the app walk, drop bad values [SDK-7326, SDK-7314, SDK-7310] ([#200](https://github.com/rudderlabs/ai-sdk-node/issues/200)) ([3ce3fd6](https://github.com/rudderlabs/ai-sdk-node/commit/3ce3fd668c21937d451b8a98cf581edd583b31c0))
* **capture:** trim input messages to the event size in linear time [SDK-7300] ([#199](https://github.com/rudderlabs/ai-sdk-node/issues/199)) ([875a20f](https://github.com/rudderlabs/ai-sdk-node/commit/875a20fbebc574dd67dc3edecd93e54d043b01c0))
* **cookies:** parse Cookie headers into a null-prototype map [SDK-7587] ([#204](https://github.com/rudderlabs/ai-sdk-node/issues/204)) ([1b440d1](https://github.com/rudderlabs/ai-sdk-node/commit/1b440d1d80104a8368820ffeb7a23147bb29eeb9))
* **cookies:** parse the Cookie header into a Map [SDK-7587] ([#209](https://github.com/rudderlabs/ai-sdk-node/issues/209)) ([b405437](https://github.com/rudderlabs/ai-sdk-node/commit/b4054378502c19d4bc370157f3de87daab328975))
* **core:** cut query strings from captured media URIs [SDK-7591] ([#210](https://github.com/rudderlabs/ai-sdk-node/issues/210)) ([b310c40](https://github.com/rudderlabs/ai-sdk-node/commit/b310c407d7de856cb3787362babd1da034dcb7d5))
* **core:** record a cancelled call with only its own details [SDK-7551] ([#211](https://github.com/rudderlabs/ai-sdk-node/issues/211)) ([f1f78a5](https://github.com/rudderlabs/ai-sdk-node/commit/f1f78a579c1ea0bb01fdf58257d11c9545949263))
* **examples:** rate-limit Clerk MCP, require chat-app JS key [SDK-7587] ([#207](https://github.com/rudderlabs/ai-sdk-node/issues/207)) ([85b6947](https://github.com/rudderlabs/ai-sdk-node/commit/85b694740c221568541266df8de435aafd477806))
* **google-genai:** count every request a failed AFC call sent [SDK-7548] ([#213](https://github.com/rudderlabs/ai-sdk-node/issues/213)) ([134be3d](https://github.com/rudderlabs/ai-sdk-node/commit/134be3d3fe059fb5beaae72a192c8158f449fbca))
* keep reasoning tokens when the output total is unknown [SDK-7572] ([#212](https://github.com/rudderlabs/ai-sdk-node/issues/212)) ([dd5dce5](https://github.com/rudderlabs/ai-sdk-node/commit/dd5dce54291d3ec643dc67f74bf914d97a1600db))
* keep the Anthropic and MCP floors above security fixes [SDK-7548] ([#208](https://github.com/rudderlabs/ai-sdk-node/issues/208)) ([9fd9072](https://github.com/rudderlabs/ai-sdk-node/commit/9fd90722499e058b7adc8310de817d5c65ab8cf8))
* keep tool-call IDs and set answer TTFT from recordCall [SDK-7547] ([#197](https://github.com/rudderlabs/ai-sdk-node/issues/197)) ([fce110b](https://github.com/rudderlabs/ai-sdk-node/commit/fce110bc8b4cfd9de7a3cb05292832528e1ddc6c))
* **mcp:** trim and match client strings in linear time [SDK-7587] ([#202](https://github.com/rudderlabs/ai-sdk-node/issues/202)) ([6529b83](https://github.com/rudderlabs/ai-sdk-node/commit/6529b83fb5e31b6fe17a8b6fabfbabc05d181822))


### Miscellaneous

* allowlist synthetic test keys for gitleaks [SDK-7587] ([#214](https://github.com/rudderlabs/ai-sdk-node/issues/214)) ([6359c24](https://github.com/rudderlabs/ai-sdk-node/commit/6359c2425d42727d56ee428f831a9c56da8d36af))
* **deps:** override uuid to 11.1.1 under @google/adk [SDK-7587] ([#206](https://github.com/rudderlabs/ai-sdk-node/issues/206)) ([e654569](https://github.com/rudderlabs/ai-sdk-node/commit/e6545697abd6614037a86835585d6fce833c2a37))
* **deps:** remove obsolete minimatch override and update to 11.0.10 ([#190](https://github.com/rudderlabs/ai-sdk-node/issues/190)) ([87f90f8](https://github.com/rudderlabs/ai-sdk-node/commit/87f90f8827705969d9affbfb714e06dff143b82f))
* run every job on GitHub-hosted runners [SDK-7587] ([#203](https://github.com/rudderlabs/ai-sdk-node/issues/203)) ([62a4d44](https://github.com/rudderlabs/ai-sdk-node/commit/62a4d44f30431e0aa6687ab99a7a73d82da594dc))
* stop persisting checkout credentials [SDK-7587] ([#205](https://github.com/rudderlabs/ai-sdk-node/issues/205)) ([f629213](https://github.com/rudderlabs/ai-sdk-node/commit/f629213df1b0f1ef9f288974218ed36e04acf3ce))


### Documentation

* unpin the install command [SDK-7546] ([#196](https://github.com/rudderlabs/ai-sdk-node/issues/196)) ([764bc5e](https://github.com/rudderlabs/ai-sdk-node/commit/764bc5e05e7b5548a47034efd948279183369f3a))

## [0.18.1](https://github.com/rudderlabs/ai-sdk-node/compare/v0.18.0...v0.18.1) (2026-12-07)


### Documentation

* **spec:** correct the .NET checker invocation and changelog wording [SDK-7490] ([#194](https://github.com/rudderlabs/ai-sdk-node/issues/194)) ([21a0e08](https://github.com/rudderlabs/ai-sdk-node/commit/21a0e084b627bb069f24228f52212afb36437c46))

## [0.18.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.17.0...v0.18.0) (2026-12-07)


### Features

* **check:** accept the .NET SDK's events [SDK-7490] ([#193](https://github.com/rudderlabs/ai-sdk-node/issues/193)) ([3d2479b](https://github.com/rudderlabs/ai-sdk-node/commit/3d2479b9f7beeceff00381b76f3f32941bc5501f))


### Bug Fixes

* **deps:** cap @rudderstack/rudder-sdk-node peer below 4.0.0 [SDK-7389] ([#188](https://github.com/rudderlabs/ai-sdk-node/issues/188)) ([1a36fe1](https://github.com/rudderlabs/ai-sdk-node/commit/1a36fe1b6cd27b4ac73dfaf9783df95ff3fff0b7))


### Miscellaneous

* **deps:** override tar to 8.0.5 and remove security skip ([#192](https://github.com/rudderlabs/ai-sdk-node/issues/192)) ([9b9002d](https://github.com/rudderlabs/ai-sdk-node/commit/9b9002d0f897007cee0e919c551a1af89003bcd2))
* skip newly published tar advisories in check-security ([#191](https://github.com/rudderlabs/ai-sdk-node/issues/191)) ([bd5a8dc](https://github.com/rudderlabs/ai-sdk-node/commit/bd5a8dc19382a9fc5b6e02203ae2a73cfe5670e0))

## [0.17.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.16.0...v0.17.0) (2026-11-30)


### Features

* **openai-agents:** support @openai/agents 0.22 [SDK-7264] ([#180](https://github.com/rudderlabs/ai-sdk-node/issues/180)) ([36deecc](https://github.com/rudderlabs/ai-sdk-node/commit/36deeccbb7740d8946b3d7e6f654e57f53cd6dcf))


### Bug Fixes

* **core:** handle cyclic and deep app context and properties [SDK-7299] ([#186](https://github.com/rudderlabs/ai-sdk-node/issues/186)) ([2ecc4f3](https://github.com/rudderlabs/ai-sdk-node/commit/2ecc4f3c47a658af28f0149215ae48f774cfc866))
* **core:** keep tool outcomes and durations past the call cap [SDK-6951] ([#181](https://github.com/rudderlabs/ai-sdk-node/issues/181)) ([07f9465](https://github.com/rudderlabs/ai-sdk-node/commit/07f94651ca8294c720bb6429a173249ce341efc7))


### Miscellaneous

* open only security updates from dependabot [SDK-7306] ([#187](https://github.com/rudderlabs/ai-sdk-node/issues/187)) ([7306c69](https://github.com/rudderlabs/ai-sdk-node/commit/7306c69986779ceb4e218844e0dac46a1d0ccfe1))


### Documentation

* **spec:** note that Go passes the capture-budget fixture [SDK-7248] ([#182](https://github.com/rudderlabs/ai-sdk-node/issues/182)) ([32dfd82](https://github.com/rudderlabs/ai-sdk-node/commit/32dfd828023adae9ffc263cf97fab570e79085d6))

## [0.16.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.15.0...v0.16.0) (2026-11-27)


### Features

* add joinInteraction for work that loses the SDK's context ([#143](https://github.com/rudderlabs/ai-sdk-node/issues/143)) ([d2594f5](https://github.com/rudderlabs/ai-sdk-node/commit/d2594f55005449f79076cceb121f2e0aab12ef95))


### Bug Fixes

* **capture:** bound the content walker's total work [SDK-7232] ([#167](https://github.com/rudderlabs/ai-sdk-node/issues/167)) ([b852e50](https://github.com/rudderlabs/ai-sdk-node/commit/b852e507626ec50fc4729f82c975e1e260701326))
* **core:** keep every message under the client's log threshold [SDK-7221] ([#161](https://github.com/rudderlabs/ai-sdk-node/issues/161)) ([6c840b4](https://github.com/rudderlabs/ai-sdk-node/commit/6c840b4c148315745c383225c2b774293bff86e9))
* **core:** log invalid option values by type only [SDK-7015] ([#160](https://github.com/rudderlabs/ai-sdk-node/issues/160)) ([9f231ca](https://github.com/rudderlabs/ai-sdk-node/commit/9f231cafc10c967777812c16a47296bcc520fa9c))
* **emit:** report events dropped by a full delivery queue as limit_reached [SDK-7215] ([#169](https://github.com/rudderlabs/ai-sdk-node/issues/169)) ([505ab32](https://github.com/rudderlabs/ai-sdk-node/commit/505ab32a5880d93e886ec1461d636be94d58b1c7))
* **masking:** match values split by format characters or written in fullwidth forms [SDK-7219] ([#164](https://github.com/rudderlabs/ai-sdk-node/issues/164)) ([af9b139](https://github.com/rudderlabs/ai-sdk-node/commit/af9b13983febd89ebe6926530ecc72d1b976c675))
* **mastra:** count retried, fallback and interrupted calls [SDK-7022] ([#158](https://github.com/rudderlabs/ai-sdk-node/issues/158)) ([d00d77a](https://github.com/rudderlabs/ai-sdk-node/commit/d00d77a9489c3052a69681e77cef16c5ba2ef5a5))
* **mcp:** drop non-UUID IDs, mask client info, check versions [SDK-6943] ([#159](https://github.com/rudderlabs/ai-sdk-node/issues/159)) ([ea948f9](https://github.com/rudderlabs/ai-sdk-node/commit/ea948f9b9d7b52575f0fafddac760a1158a77222))
* **mcp:** send client session IDs only when ID-shaped [SDK-7218] ([#170](https://github.com/rudderlabs/ai-sdk-node/issues/170)) ([9836d8b](https://github.com/rudderlabs/ai-sdk-node/commit/9836d8b121e0ce260eb14b97002b56baecd22207))
* **pause:** count a tool call re-reported after a resume once [SDK-7226] ([#171](https://github.com/rudderlabs/ai-sdk-node/issues/171)) ([3622f9d](https://github.com/rudderlabs/ai-sdk-node/commit/3622f9d7107973653b822af170d312b903db0a87))
* **pause:** keep context and pending call content across a JSON restore [SDK-6945, SDK-7019] ([#175](https://github.com/rudderlabs/ai-sdk-node/issues/175)) ([35c6f17](https://github.com/rudderlabs/ai-sdk-node/commit/35c6f17687f14c8c23848b97735133a60d4bb41d))
* report late vendor failures on paused tool events [SDK-6934] ([#162](https://github.com/rudderlabs/ai-sdk-node/issues/162)) ([2d680b0](https://github.com/rudderlabs/ai-sdk-node/commit/2d680b00e8630cc80e189bfbb6ffe11a6326e62a))
* **tracing:** drop a detached span whose owner is ambiguous [SDK-7017] ([#174](https://github.com/rudderlabs/ai-sdk-node/issues/174)) ([655c089](https://github.com/rudderlabs/ai-sdk-node/commit/655c0896bbd4d4fd1d77fe52761c854b73e46835))


### Miscellaneous

* **deps:** bump the npm-non-major group across 1 directory with 44 updates ([#172](https://github.com/rudderlabs/ai-sdk-node/issues/172)) ([59a2c19](https://github.com/rudderlabs/ai-sdk-node/commit/59a2c1994b65cee1390c6a639918094a4ba6f159))
* **deps:** bump the npm-security group across 1 directory with 2 updates ([#154](https://github.com/rudderlabs/ai-sdk-node/issues/154)) ([b0b536f](https://github.com/rudderlabs/ai-sdk-node/commit/b0b536fc61cffd7c7d45553e5a9e40666361e2c1))
* drop a test that duplicates another [SDK-7032] ([#157](https://github.com/rudderlabs/ai-sdk-node/issues/157)) ([6b79873](https://github.com/rudderlabs/ai-sdk-node/commit/6b7987303768709bbb270cdc967e180cdf6d183e))
* make the full-matrix jobs pass on Node 24 and the lowest peers [SDK-7258] ([#176](https://github.com/rudderlabs/ai-sdk-node/issues/176)) ([a242321](https://github.com/rudderlabs/ai-sdk-node/commit/a242321916553e9961dc2719ceb21b14d9bce145))
* remove unused code and simplify docs [SDK-7231] ([#163](https://github.com/rudderlabs/ai-sdk-node/issues/163)) ([574974e](https://github.com/rudderlabs/ai-sdk-node/commit/574974ef1ceaaa0b107263879076f026504f8104))
* run on ARC runners, latest Node only on PRs [SDK-7032] ([#155](https://github.com/rudderlabs/ai-sdk-node/issues/155)) ([cbd3574](https://github.com/rudderlabs/ai-sdk-node/commit/cbd3574cdca081088be4e15bbdc239cf93690cf8))
* **spec:** add event-size scenarios for multibyte answers [SDK-7229] ([#166](https://github.com/rudderlabs/ai-sdk-node/issues/166)) ([b453efb](https://github.com/rudderlabs/ai-sdk-node/commit/b453efb61837cdfdfe9913fb7df0d7c40fe3cea7))
* **spec:** add the is_error with successful: false fixture case [SDK-7225] ([#173](https://github.com/rudderlabs/ai-sdk-node/issues/173)) ([0512879](https://github.com/rudderlabs/ai-sdk-node/commit/05128790f434a25cd3cc771936667cc97257ab90))


### Documentation

* restore facts dropped by the docs cleanup [SDK-7231] ([#168](https://github.com/rudderlabs/ai-sdk-node/issues/168)) ([76474c4](https://github.com/rudderlabs/ai-sdk-node/commit/76474c4447598db9eb22dbd4e6d20932d51890e3))

## [0.15.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.14.0...v0.15.0) (2026-11-18)


### Features

* **mcp:** name Claude-User, Codex, Copilot CLI and Devin from the User-Agent ([#135](https://github.com/rudderlabs/ai-sdk-node/issues/135)) ([3be5964](https://github.com/rudderlabs/ai-sdk-node/commit/3be5964a22e78ec839992520e2d8813b5b61e394))
* **mcp:** record the calling model on mcp_tool_called ([#129](https://github.com/rudderlabs/ai-sdk-node/issues/129)) ([afd1dc6](https://github.com/rudderlabs/ai-sdk-node/commit/afd1dc606dbc87968bdba3d5485669e45467ef7e))
* send one span per call with emitSpans and the span processor ([#130](https://github.com/rudderlabs/ai-sdk-node/issues/130)) ([74b11cd](https://github.com/rudderlabs/ai-sdk-node/commit/74b11cd77155723f163fa29afec8f9a7945adee5))


### Bug Fixes

* **core:** honour toJSON when capturing content ([#149](https://github.com/rudderlabs/ai-sdk-node/issues/149)) ([8701335](https://github.com/rudderlabs/ai-sdk-node/commit/8701335e633edc65a41b85c44ff20ceaec28e659))
* **core:** sanitize errors in debug logging ([#147](https://github.com/rudderlabs/ai-sdk-node/issues/147)) ([59ca2b5](https://github.com/rudderlabs/ai-sdk-node/commit/59ca2b5822e5bf38e22d733af8d25ae1f759e8c2))
* correct pause, overflow, twin and snapshot call accounting ([#137](https://github.com/rudderlabs/ai-sdk-node/issues/137)) ([c838f86](https://github.com/rudderlabs/ai-sdk-node/commit/c838f8657b9bccd92b681e3f417a327a030c4a4a))
* count a tool a pause waits on once, in the resumed segment ([#141](https://github.com/rudderlabs/ai-sdk-node/issues/141)) ([cb7ce83](https://github.com/rudderlabs/ai-sdk-node/commit/cb7ce834432aa363a0dd95bd6e45355d330a4a18))
* **google-adk:** count AgentTool child runs in the caller's answer ([#131](https://github.com/rudderlabs/ai-sdk-node/issues/131)) ([d82c27f](https://github.com/rudderlabs/ai-sdk-node/commit/d82c27f25f0f189e9a53ee9424a3baeba76b5dd3))
* keep internal outputFailure out of the public ToolResult type ([#133](https://github.com/rudderlabs/ai-sdk-node/issues/133)) ([f7d3e5d](https://github.com/rudderlabs/ai-sdk-node/commit/f7d3e5d39b039fd4ec6172e18d3e36669157bdd8))
* **mcp:** attach error_message only after the response write succeeds ([#145](https://github.com/rudderlabs/ai-sdk-node/issues/145)) ([029e4a1](https://github.com/rudderlabs/ai-sdk-node/commit/029e4a1ba70f1f8ef041f84149a04d5b83ddc23b))
* **mcp:** read traceparent by the W3C rule and trim wire IDs like Python ([#140](https://github.com/rudderlabs/ai-sdk-node/issues/140)) ([53975b9](https://github.com/rudderlabs/ai-sdk-node/commit/53975b995158002baa88de6f6b5a94bab9813297))
* **otel:** keep a product span's owner from span start ([#148](https://github.com/rudderlabs/ai-sdk-node/issues/148)) ([5a3f7ac](https://github.com/rudderlabs/ai-sdk-node/commit/5a3f7acfd093f8dc80e377c8faef4885cce72a71))
* reuse the SDK's parsed response instead of reading the body twice ([#136](https://github.com/rudderlabs/ai-sdk-node/issues/136)) ([3e98a93](https://github.com/rudderlabs/ai-sdk-node/commit/3e98a93d373a4210648bbc5f38c78323b9f1ae60))


### Miscellaneous

* add overhead benchmarks, a load test and property tests ([#132](https://github.com/rudderlabs/ai-sdk-node/issues/132)) ([193a3d3](https://github.com/rudderlabs/ai-sdk-node/commit/193a3d3e4f40bed021b87cd2709eead7b3470d8f))
* **deps:** bump @hono/node-server from 2.1.5 to 2.1.6 in the npm-security group across 1 directory ([#110](https://github.com/rudderlabs/ai-sdk-node/issues/110)) ([d45d90e](https://github.com/rudderlabs/ai-sdk-node/commit/d45d90e58853291c246a5c9939f6292af0472ede))
* **deps:** bump step-security/harden-runner from 2.22.3 to 2.22.4 in the github-actions-version group ([#146](https://github.com/rudderlabs/ai-sdk-node/issues/146)) ([9fd57e0](https://github.com/rudderlabs/ai-sdk-node/commit/9fd57e0f3be7d9f649cc8214af86a9b3010da2c3))
* skip the unpatched picomatch ReDoS advisory in the security audit ([#150](https://github.com/rudderlabs/ai-sdk-node/issues/150)) ([18b433b](https://github.com/rudderlabs/ai-sdk-node/commit/18b433b817e541cc203503516ef0cefde121c107))

## [0.14.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.13.0...v0.14.0) (2026-11-16)


### Features

* accept a per-feature captureContent policy ([#126](https://github.com/rudderlabs/ai-sdk-node/issues/126)) ([f0711dd](https://github.com/rudderlabs/ai-sdk-node/commit/f0711dd9ed3d03d18cfc03ee24f0cd9ca44019bc))
* **google-adk:** add a Google ADK plugin ([#122](https://github.com/rudderlabs/ai-sdk-node/issues/122)) ([9fef83e](https://github.com/rudderlabs/ai-sdk-node/commit/9fef83e50b821b598a948554aa94042240b609d2))
* **mastra:** add a Mastra observability exporter ([#118](https://github.com/rudderlabs/ai-sdk-node/issues/118)) ([edd2f19](https://github.com/rudderlabs/ai-sdk-node/commit/edd2f198cbe50ecae216f64cfcc6cfd0b3f0dc1e))
* **mcp:** name HTTP clients from the User-Agent when no clientInfo is found ([#112](https://github.com/rudderlabs/ai-sdk-node/issues/112)) ([402b85e](https://github.com/rudderlabs/ai-sdk-node/commit/402b85eef27918f2c7aaedb2ab5ea31558f68b88))
* **mcp:** send an opt-in redacted error_message on failed requests ([#114](https://github.com/rudderlabs/ai-sdk-node/issues/114)) ([52a90aa](https://github.com/rudderlabs/ai-sdk-node/commit/52a90aa88e249aa9ffa635b3c2e7cb8ce3b2e8a7))
* record framework integration spans under emitSpans ([#113](https://github.com/rudderlabs/ai-sdk-node/issues/113)) ([f701db7](https://github.com/rudderlabs/ai-sdk-node/commit/f701db748db35a55bf2242dcef516ca5618ce7d4))


### Bug Fixes

* count a forced schema tool with no result as structured output ([#128](https://github.com/rudderlabs/ai-sdk-node/issues/128)) ([b6305c8](https://github.com/rudderlabs/ai-sdk-node/commit/b6305c8b489d9eb625f15dceff76c5e53639e495))
* count a model request once when spans nest or LlamaIndex adds a prep span ([#127](https://github.com/rudderlabs/ai-sdk-node/issues/127)) ([4c45ce4](https://github.com/rudderlabs/ai-sdk-node/commit/4c45ce4049f993c6afcf0d40a1df99f16cc583ce))
* count aisdk() agent model calls once with the model name ([#120](https://github.com/rudderlabs/ai-sdk-node/issues/120)) ([b4d3b95](https://github.com/rudderlabs/ai-sdk-node/commit/b4d3b9588a61eb0712ca98a87d8d9a669e720b11))
* count tool outputs with successful false as failed calls ([#121](https://github.com/rudderlabs/ai-sdk-node/issues/121)) ([dbfe9d6](https://github.com/rudderlabs/ai-sdk-node/commit/dbfe9d6713244d70f58fd28f4e0b77ee897e3d56))
* map cache writes, provider IDs, finish reasons, Traceloop tools and Mirascope usage ([#125](https://github.com/rudderlabs/ai-sdk-node/issues/125)) ([a163a1d](https://github.com/rudderlabs/ai-sdk-node/commit/a163a1daf5a2e20af7710fc2353346d16fcdac85))
* treat Pydantic AI, Mirascope and Eve message keys as span content ([#123](https://github.com/rudderlabs/ai-sdk-node/issues/123)) ([8032470](https://github.com/rudderlabs/ai-sdk-node/commit/80324706455d2f727b0f77a8b0f27e75c4a0d0fb))
* treat Pydantic AI, Mirascope and Eve message keys as span content ([#123](https://github.com/rudderlabs/ai-sdk-node/issues/123)) ([9eaaf64](https://github.com/rudderlabs/ai-sdk-node/commit/9eaaf64af8a865351140424c018905a23fdd3e7e))


### Documentation

* add a Using Composio note to the integrations guide ([#115](https://github.com/rudderlabs/ai-sdk-node/issues/115)) ([56ae36b](https://github.com/rudderlabs/ai-sdk-node/commit/56ae36b8f07cea6ea21dc004acbaaf56e10cf1a1))
* **mcp:** add auth provider recipe for identifying users ([#116](https://github.com/rudderlabs/ai-sdk-node/issues/116)) ([7d57e82](https://github.com/rudderlabs/ai-sdk-node/commit/7d57e8240255b69e6868f8c00703fe34df899138))
* **tracing:** add a verified Convex guide for span product events ([#124](https://github.com/rudderlabs/ai-sdk-node/issues/124)) ([4780dc8](https://github.com/rudderlabs/ai-sdk-node/commit/4780dc816e18141c22ccb4913f78542e76c64db2))
* **tracing:** add a verified Convex guide for span product events ([#124](https://github.com/rudderlabs/ai-sdk-node/issues/124)) ([01edb07](https://github.com/rudderlabs/ai-sdk-node/commit/01edb0755a7f6d67e409fa171dc0b7473435e008))

## [0.13.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.12.0...v0.13.0) (2026-11-13)


### Features

* add acceptOutput so an accepted token cap does not decide the outcome ([#102](https://github.com/rudderlabs/ai-sdk-node/issues/102)) ([2cacac9](https://github.com/rudderlabs/ai-sdk-node/commit/2cacac98cccf01636bc231bb026c35e27ea991a7))
* add per-call input and output text to ai_llm_response_received ([#101](https://github.com/rudderlabs/ai-sdk-node/issues/101)) ([ab2bfcc](https://github.com/rudderlabs/ai-sdk-node/commit/ab2bfccfa3869bb509bdfaf470baa79e409e3e26))
* emit wrapper and manual spans with emitSpans ([#106](https://github.com/rudderlabs/ai-sdk-node/issues/106)) ([e022381](https://github.com/rudderlabs/ai-sdk-node/commit/e022381d269dd75831a4f28b6cd10ffb53e67a47))
* export maskText and trim intents and labels like Python and Go ([#108](https://github.com/rudderlabs/ai-sdk-node/issues/108)) ([c878224](https://github.com/rudderlabs/ai-sdk-node/commit/c8782249ee677bc2782476e1c0c531e4658cc068))
* **mcp:** add clientInfoFallback, resolved after remembered clients ([#107](https://github.com/rudderlabs/ai-sdk-node/issues/107)) ([ae7550c](https://github.com/rudderlabs/ai-sdk-node/commit/ae7550cce7cf065b1368a78bf499bb4e04f54cb0))


### Miscellaneous

* normalise the SDK version in recorded spans-off fixtures ([#111](https://github.com/rudderlabs/ai-sdk-node/issues/111)) ([87d848c](https://github.com/rudderlabs/ai-sdk-node/commit/87d848c67e866c94689fea61f25b913210aa4070))

## [0.12.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.11.0...v0.12.0) (2026-11-12)


### Features

* add trackClassification for app-sent classifications ([#95](https://github.com/rudderlabs/ai-sdk-node/issues/95)) ([5148eb2](https://github.com/rudderlabs/ai-sdk-node/commit/5148eb28bb76515f02320981e1aab616455ad0eb))
* **mcp:** add OAuth client and remembered client name to MCP events ([#93](https://github.com/rudderlabs/ai-sdk-node/issues/93)) ([8e1d44a](https://github.com/rudderlabs/ai-sdk-node/commit/8e1d44ae3557ca14bb350569284031094ebe0be5))
* **mcp:** add opt-in submit_feedback tool and deprecate request_capability ([#99](https://github.com/rudderlabs/ai-sdk-node/issues/99)) ([399b94c](https://github.com/rudderlabs/ai-sdk-node/commit/399b94ce204fb97a6f1929442bdb5f667159a241))
* **spec:** add per-call content and wrapper span contract ([#94](https://github.com/rudderlabs/ai-sdk-node/issues/94)) ([2f4a6c9](https://github.com/rudderlabs/ai-sdk-node/commit/2f4a6c9bd3e193bb79c8587d9a2e58c096f5cfb8))


### Bug Fixes

* **mcp:** give the request_capability tool a title and full annotations ([#91](https://github.com/rudderlabs/ai-sdk-node/issues/91)) ([6ffd378](https://github.com/rudderlabs/ai-sdk-node/commit/6ffd378c1035c7ea63cc8f3c452e0e84bd045c63))
* **mcp:** keep client-controlled text out of MCP events ([#96](https://github.com/rudderlabs/ai-sdk-node/issues/96)) ([37a21e5](https://github.com/rudderlabs/ai-sdk-node/commit/37a21e59febea540b30527805a1930426551ad14))
* **tracing:** mask strings inside structured content attributes ([#98](https://github.com/rudderlabs/ai-sdk-node/issues/98)) ([d0bf63c](https://github.com/rudderlabs/ai-sdk-node/commit/d0bf63c00d31ed05058b38c0f267a04e7c537257))
* **tracing:** strip error text and content keys from all attribute locations ([#97](https://github.com/rudderlabs/ai-sdk-node/issues/97)) ([6c47de8](https://github.com/rudderlabs/ai-sdk-node/commit/6c47de8b57b4c4ae8c540aa95efd13e5b16400de))

## [0.11.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.10.0...v0.11.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* fixes from the production audit of AI events ([#88](https://github.com/rudderlabs/ai-sdk-node/issues/88))

### Bug Fixes

* fixes from the production audit of AI events ([#88](https://github.com/rudderlabs/ai-sdk-node/issues/88)) ([c8fe7f3](https://github.com/rudderlabs/ai-sdk-node/commit/c8fe7f3d780a9f25fcef3d892105e5b08a0fb028))

## [0.10.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.9.1...v0.10.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **mcp:** turn request_context off by default ([#85](https://github.com/rudderlabs/ai-sdk-node/issues/85))

### Features

* **mcp:** turn request_context off by default ([#85](https://github.com/rudderlabs/ai-sdk-node/issues/85)) ([aac1a24](https://github.com/rudderlabs/ai-sdk-node/commit/aac1a249a64d070624fb7840e694ae697b54628d))


### Miscellaneous

* **deps:** test against @rudderstack/rudder-sdk-node 3.1.1 ([#87](https://github.com/rudderlabs/ai-sdk-node/issues/87)) ([a504539](https://github.com/rudderlabs/ai-sdk-node/commit/a5045395769efbf48d64be14f59db520d934db54))

## [0.9.1](https://github.com/rudderlabs/ai-sdk-node/compare/v0.9.0...v0.9.1) (2026-11-04)


### Bug Fixes

* **claude-agent-sdk:** bind the interaction when the stream is first read ([#84](https://github.com/rudderlabs/ai-sdk-node/issues/84)) ([25caad2](https://github.com/rudderlabs/ai-sdk-node/commit/25caad2c6e2d852a7979c9ed54e45d7ed5d5249b))


### Miscellaneous

* **deps:** override minimatch to 11.0.4 (GHSA-g3hv-75wg-m249) ([#82](https://github.com/rudderlabs/ai-sdk-node/issues/82)) ([cfd75c4](https://github.com/rudderlabs/ai-sdk-node/commit/cfd75c466968a8214a5942bc3c792161750cb9d0))

## [0.9.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.8.0...v0.9.0) (2026-11-04)


### Features

* add usage lifecycle options and fix Claude adapter usage gaps ([#73](https://github.com/rudderlabs/ai-sdk-node/issues/73)) ([93da8f0](https://github.com/rudderlabs/ai-sdk-node/commit/93da8f0df047eda03222bf9cc448206736406740))
* **catalog:** cover every SDK property and reuse shared properties ([#75](https://github.com/rudderlabs/ai-sdk-node/issues/75)) ([077c2a6](https://github.com/rudderlabs/ai-sdk-node/commit/077c2a60d5808b16c75387cf45638eca479b508f))
* **mcp:** fill event gaps on stateless servers ([#80](https://github.com/rudderlabs/ai-sdk-node/issues/80)) ([54d7248](https://github.com/rudderlabs/ai-sdk-node/commit/54d7248bc149ff6424e691989344a287ecc51f80))


### Miscellaneous

* **deps:** bump step-security/harden-runner from 2.22.2 to 2.22.3 in the github-actions-version group ([#77](https://github.com/rudderlabs/ai-sdk-node/issues/77)) ([c51277b](https://github.com/rudderlabs/ai-sdk-node/commit/c51277bc8e6d481a8a9c66dec8b94288576d9379))
* **deps:** bump the npm groups from Dependabot [#71](https://github.com/rudderlabs/ai-sdk-node/issues/71) and [#72](https://github.com/rudderlabs/ai-sdk-node/issues/72) ([#74](https://github.com/rudderlabs/ai-sdk-node/issues/74)) ([9bf4dc1](https://github.com/rudderlabs/ai-sdk-node/commit/9bf4dc1058708beff8b71bd40618f915d9f9938f))
* **deps:** bump the npm-non-major group across 4 directories with 20 updates ([#78](https://github.com/rudderlabs/ai-sdk-node/issues/78)) ([7f64df1](https://github.com/rudderlabs/ai-sdk-node/commit/7f64df1398c2e56f20f5a04572fd0d32408ada80))
* **deps:** test against @rudderstack/rudder-sdk-node 3.1.0 ([#81](https://github.com/rudderlabs/ai-sdk-node/issues/81)) ([d39ebf3](https://github.com/rudderlabs/ai-sdk-node/commit/d39ebf37cf5fc322433648c43513db664be6a2df))

## [0.8.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.7.0...v0.8.0) (2026-10-30)


### Features

* add one-shot interactions and v0.4 client events ([#65](https://github.com/rudderlabs/ai-sdk-node/issues/65)) ([9fd357f](https://github.com/rudderlabs/ai-sdk-node/commit/9fd357f8c40738c88ee0aba65f56598ed0e50c2e))
* add per-event sampling with sample_rate ([#67](https://github.com/rudderlabs/ai-sdk-node/issues/67)) ([5c0ce30](https://github.com/rudderlabs/ai-sdk-node/commit/5c0ce303fa2999c13ca5cc6eaccf69580859924a))
* add v0.4 server fields from the customer audit ([#66](https://github.com/rudderlabs/ai-sdk-node/issues/66)) ([3622798](https://github.com/rudderlabs/ai-sdk-node/commit/36227983663c03ba457c7b43de6b38f6931dec5d))
* **spec:** release AI events spec v0.4.0 ([#69](https://github.com/rudderlabs/ai-sdk-node/issues/69)) ([b8309d5](https://github.com/rudderlabs/ai-sdk-node/commit/b8309d5c38c252009a7a63ffcec424ede2c6cbd1))
* support runs that pause and resume more than once ([#68](https://github.com/rudderlabs/ai-sdk-node/issues/68)) ([efe3c3e](https://github.com/rudderlabs/ai-sdk-node/commit/efe3c3e17c986bcd88fc901385f3165842f55928))


### Miscellaneous

* move the PR title check to check-pr-title v2.0.3 ([#63](https://github.com/rudderlabs/ai-sdk-node/issues/63)) ([a3b72a5](https://github.com/rudderlabs/ai-sdk-node/commit/a3b72a533c7044c3777cbb5ff7d02c26e65f2f08))

## [0.7.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.6.0...v0.7.0) (2026-10-27)


### Features

* add the migration check command and a recording client ([#60](https://github.com/rudderlabs/ai-sdk-node/issues/60)) ([5e5c969](https://github.com/rudderlabs/ai-sdk-node/commit/5e5c96925f9cc3abdd0a9c932a7405c4b5fb664d))


### Bug Fixes

* argument_keys set diff, usage on stream errors, app_error ([#62](https://github.com/rudderlabs/ai-sdk-node/issues/62)) ([6758604](https://github.com/rudderlabs/ai-sdk-node/commit/6758604e11ca65ead3e4157a92b8c8f91dafa9c7))
* pass the RudderStack client's flush errors to onError ([#61](https://github.com/rudderlabs/ai-sdk-node/issues/61)) ([7098299](https://github.com/rudderlabs/ai-sdk-node/commit/7098299110943be7f80fc2f1fc5b332f19954d66))


### Miscellaneous

* **deps:** bump next to 16.4.2 and ip-address to 10.7.4 ([#52](https://github.com/rudderlabs/ai-sdk-node/issues/52)) ([fb5cde9](https://github.com/rudderlabs/ai-sdk-node/commit/fb5cde9baa1ff5db15551c953851dcea99bbb4d6))
* **deps:** bump openai to 7.34.0 and patch audit advisories ([#56](https://github.com/rudderlabs/ai-sdk-node/issues/56)) ([e143c63](https://github.com/rudderlabs/ai-sdk-node/commit/e143c63ae091701c0395e3588ae78cacf94e7ea4))
* **deps:** bump step-security/harden-runner from 2.22.1 to 2.22.2 in the github-actions-version group ([#58](https://github.com/rudderlabs/ai-sdk-node/issues/58)) ([59cc8b3](https://github.com/rudderlabs/ai-sdk-node/commit/59cc8b3e484603a4a301bf80bbc04abf08305e8a))
* **deps:** bump the npm-non-major group across 2 directories with 11 updates ([#59](https://github.com/rudderlabs/ai-sdk-node/issues/59)) ([51cfd2d](https://github.com/rudderlabs/ai-sdk-node/commit/51cfd2d852b158ae5d6e55608f25c87a72388fda))
* **deps:** bump the npm-non-major group across 6 directories with 25 updates ([#54](https://github.com/rudderlabs/ai-sdk-node/issues/54)) ([56d0c40](https://github.com/rudderlabs/ai-sdk-node/commit/56d0c402ed4a276d7ce00cbc7ca8a28ac21f337f))
* **deps:** patch dev audit alerts and hold example-breaking majors ([#57](https://github.com/rudderlabs/ai-sdk-node/issues/57)) ([1dfcaa7](https://github.com/rudderlabs/ai-sdk-node/commit/1dfcaa7b7ca167318d5e6155a5959e04a178d049))

## [0.6.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.5.0...v0.6.0) (2026-10-23)


### Features

* bound the SDK's memory with configurable limits ([#50](https://github.com/rudderlabs/ai-sdk-node/issues/50)) ([01fdebd](https://github.com/rudderlabs/ai-sdk-node/commit/01fdebd0ac21dd76d8c8cc4f2335b326d00e1b00))
* drain clients on flush, add shutdown() and an exit flush ([#51](https://github.com/rudderlabs/ai-sdk-node/issues/51)) ([9663273](https://github.com/rudderlabs/ai-sdk-node/commit/9663273596461ebc69fe538ad75c24287c82ba5c))


### Bug Fixes

* contain every SDK failure and add an onError hook ([#49](https://github.com/rudderlabs/ai-sdk-node/issues/49)) ([698d5c7](https://github.com/rudderlabs/ai-sdk-node/commit/698d5c786179ae8639aabb40caec995c9e9354f7))
* match Bedrock/Vertex model IDs and sort MCP name lists ([#48](https://github.com/rudderlabs/ai-sdk-node/issues/48)) ([47a1c69](https://github.com/rudderlabs/ai-sdk-node/commit/47a1c69380fcdaf417383b199166e586ce1db130))
* **pricing:** price India-region Bedrock inference profiles ([#46](https://github.com/rudderlabs/ai-sdk-node/issues/46)) ([52fa555](https://github.com/rudderlabs/ai-sdk-node/commit/52fa555efe7f7a2b4303c79d9ec787e33fe3241f))

## [0.5.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.4.0...v0.5.0) (2026-10-19)


### ⚠ BREAKING CHANGES

* apply the cross-SDK parity round-up fixes ([#44](https://github.com/rudderlabs/ai-sdk-node/issues/44))
* make trace_id from spans opt-in ([#40](https://github.com/rudderlabs/ai-sdk-node/issues/40))
* align AI events with spec v0.3 ([#32](https://github.com/rudderlabs/ai-sdk-node/issues/32))

### Features

* add provider and serverless examples, LangChain and Gemini fixes ([#31](https://github.com/rudderlabs/ai-sdk-node/issues/31)) ([f4a90f4](https://github.com/rudderlabs/ai-sdk-node/commit/f4a90f4c5c7a35b33dc7291e26ae17559595a9f5))
* align AI events with spec v0.3 ([#32](https://github.com/rudderlabs/ai-sdk-node/issues/32)) ([aa8883b](https://github.com/rudderlabs/ai-sdk-node/commit/aa8883beacb021c74fecec575199eeded006e45c))
* make trace_id from spans opt-in ([#40](https://github.com/rudderlabs/ai-sdk-node/issues/40)) ([50afb54](https://github.com/rudderlabs/ai-sdk-node/commit/50afb54944b8a0c9aa207b210924fb152adee982))
* **mcp:** add MCP server events with wrapMcpServer ([#33](https://github.com/rudderlabs/ai-sdk-node/issues/33)) ([e447262](https://github.com/rudderlabs/ai-sdk-node/commit/e447262f454a9fe9ebf45faeb52c904110cb023f))
* **mcp:** support the MCP TypeScript SDK 2.x ([#34](https://github.com/rudderlabs/ai-sdk-node/issues/34)) ([76c2a2f](https://github.com/rudderlabs/ai-sdk-node/commit/76c2a2f36cecc9cf250109e63d22be6e0e2047a5))


### Bug Fixes

* apply the cross-SDK parity round-up fixes ([#44](https://github.com/rudderlabs/ai-sdk-node/issues/44)) ([5d6ff37](https://github.com/rudderlabs/ai-sdk-node/commit/5d6ff37b475e3161a0ad2e05d491f23aa2820445))
* send requested_model when streaming and mcp_server for Agents MCP ([#45](https://github.com/rudderlabs/ai-sdk-node/issues/45)) ([d9724d1](https://github.com/rudderlabs/ai-sdk-node/commit/d9724d1a9913ee5440cc3a6fa0cf4b8737eb022a))


### Miscellaneous

* **deps:** bump actions/create-github-app-token from 3.2.0 to 3.3.0 ([#41](https://github.com/rudderlabs/ai-sdk-node/issues/41)) ([478aaf8](https://github.com/rudderlabs/ai-sdk-node/commit/478aaf81e80bf0be7e604c313dafada8c1563f7a))
* **deps:** bump the npm-major group across 2 directories with 2 updates ([#43](https://github.com/rudderlabs/ai-sdk-node/issues/43)) ([8f1f5cf](https://github.com/rudderlabs/ai-sdk-node/commit/8f1f5cf6f5607e9e36fa4a689a11c615a082f1a1))
* **deps:** bump the npm-non-major group across 4 directories with 16 updates ([#42](https://github.com/rudderlabs/ai-sdk-node/issues/42)) ([922d9c0](https://github.com/rudderlabs/ai-sdk-node/commit/922d9c0b8ceefd9f57ece1ec7d35e97e2ebd15a0))
* **deps:** bump the npm-non-major group across 4 directories with 5 updates ([#35](https://github.com/rudderlabs/ai-sdk-node/issues/35)) ([5a3fbfa](https://github.com/rudderlabs/ai-sdk-node/commit/5a3fbfad4bf521cd520e9060ef03836b4628c527))
* **deps:** skip TypeScript 7 until typescript-eslint supports it ([#39](https://github.com/rudderlabs/ai-sdk-node/issues/39)) ([585d7bc](https://github.com/rudderlabs/ai-sdk-node/commit/585d7bc8ba4c6e0cae95a46104814b2abb927761))

## [0.4.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.3.0...v0.4.0) (2026-10-14)


### Features

* add Bedrock Converse tracking and cloud model-ID pricing ([#20](https://github.com/rudderlabs/ai-sdk-node/issues/20)) ([f9192eb](https://github.com/rudderlabs/ai-sdk-node/commit/f9192eb7570c962856adaeddd212645bb5fde3d9))
* add local-model and cassette example tiers ([#25](https://github.com/rudderlabs/ai-sdk-node/issues/25)) ([ceb4bc2](https://github.com/rudderlabs/ai-sdk-node/commit/ceb4bc23c668ac9916ab0c86e3771067cbd070d0))
* add multi-agent AI event breakdowns ([#19](https://github.com/rudderlabs/ai-sdk-node/issues/19)) ([6f08395](https://github.com/rudderlabs/ai-sdk-node/commit/6f083956f14edb8b07e47fff6f511a80110943e6))
* add reasoning tokens and Google Gen AI integration ([#22](https://github.com/rudderlabs/ai-sdk-node/issues/22)) ([7f962bb](https://github.com/rudderlabs/ai-sdk-node/commit/7f962bb892f9478ef9d234e8e49af806f3471fae))
* **examples:** add agent, bot and stream-failure examples ([#30](https://github.com/rudderlabs/ai-sdk-node/issues/30)) ([68a3292](https://github.com/rudderlabs/ai-sdk-node/commit/68a329273a8b4a300ad6dde025251913a8e63422))
* **openai-agents:** track OpenAI Agents SDK runs ([#21](https://github.com/rudderlabs/ai-sdk-node/issues/21)) ([3b015ec](https://github.com/rudderlabs/ai-sdk-node/commit/3b015ec2cbb534a31f7fbc22e03aaa8b5db2cb51))
* support OpenRouter, LiteLLM proxy, and Vercel AI Gateway ([#29](https://github.com/rudderlabs/ai-sdk-node/issues/29)) ([e6156bd](https://github.com/rudderlabs/ai-sdk-node/commit/e6156bddef5527916f2cabcf7c2d75a6827756b7))


### Bug Fixes

* contain analytics failures and CLI-only usage ([#18](https://github.com/rudderlabs/ai-sdk-node/issues/18)) ([a839e97](https://github.com/rudderlabs/ai-sdk-node/commit/a839e9706fd905489d32e7ee6d18a6f66e9ac1f4))
* correct AI SDK integration parity and usage handling ([#28](https://github.com/rudderlabs/ai-sdk-node/issues/28)) ([2c24066](https://github.com/rudderlabs/ai-sdk-node/commit/2c2406627f9f455ca8f276f388b831c6a8a118c9))


### Miscellaneous

* complete parked Node SDK follow-ups ([#17](https://github.com/rudderlabs/ai-sdk-node/issues/17)) ([58f6555](https://github.com/rudderlabs/ai-sdk-node/commit/58f6555375b3586281fbdd86ea2b8910caf7a1cc))

## [0.3.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.2.0...v0.3.0) (2026-10-13)


### Features

* add opt-in tool_breakdown to ai_response_received ([#13](https://github.com/rudderlabs/ai-sdk-node/issues/13)) ([02e5beb](https://github.com/rudderlabs/ai-sdk-node/commit/02e5beb2f2e2ad9dca0c524d0f2a1e4197505039))

## [0.2.0](https://github.com/rudderlabs/ai-sdk-node/compare/v0.1.2...v0.2.0) (2026-10-13)


### Features

* **tracing:** merge the OpenTelemetry tracing SDK into @rudderstack/ai ([#8](https://github.com/rudderlabs/ai-sdk-node/issues/8)) ([e9ea317](https://github.com/rudderlabs/ai-sdk-node/commit/e9ea317a21f086efc8c37c941860eeddd600e61c))


### Bug Fixes

* resumed Claude session usage, unknown costs, feedback retraction ([#11](https://github.com/rudderlabs/ai-sdk-node/issues/11)) ([a451702](https://github.com/rudderlabs/ai-sdk-node/commit/a451702e10a58c83b3227a95f0d5182dcf6ff573))

## [0.1.2](https://github.com/rudderlabs/ai-sdk-node/compare/v0.1.1...v0.1.2) (2026-10-09)


### Miscellaneous

* **deps-dev:** bump @types/node from 24.19.1 to 26.6.4 in the npm-major group across 1 directory ([#5](https://github.com/rudderlabs/ai-sdk-node/issues/5)) ([cdcdb92](https://github.com/rudderlabs/ai-sdk-node/commit/cdcdb92b4b85af80071333465425036fab5d2960))
* let npm decide provenance so internal-repo publishes work ([#6](https://github.com/rudderlabs/ai-sdk-node/issues/6)) ([db89c3e](https://github.com/rudderlabs/ai-sdk-node/commit/db89c3ef6a77c04b206cd29ace6f1184b7eaea8c))

## [0.1.1](https://github.com/rudderlabs/ai-sdk-node/compare/v0.1.0...v0.1.1) (2026-10-09)


### Miscellaneous

* let release-please pick versions after 0.1.0 ([#3](https://github.com/rudderlabs/ai-sdk-node/issues/3)) ([54ba725](https://github.com/rudderlabs/ai-sdk-node/commit/54ba7252eb96109a43ebe2d48e63d533d17dc35e))

## 0.1.0 (2026-10-09)


### Features

* initial release of @rudderstack/ai ([#1](https://github.com/rudderlabs/ai-sdk-node/issues/1)) ([5fd8f40](https://github.com/rudderlabs/ai-sdk-node/commit/5fd8f40dd2bbd2972d95026a4fde895c78b1d8ca))


### Miscellaneous

* initial commit ([9342d6f](https://github.com/rudderlabs/ai-sdk-node/commit/9342d6f2ae78550eafc25afab9730ef52c1678ea))
