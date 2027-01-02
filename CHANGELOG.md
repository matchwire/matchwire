# Changelog

## [0.18.1](https://github.com/matchwire/matchwire/compare/v0.18.0...v0.18.1) (2027-01-02)


### Bug Fixes

* **db:** hide unanswered matches while a candidate is outside matching ([#174](https://github.com/matchwire/matchwire/issues/174)) ([cad0244](https://github.com/matchwire/matchwire/commit/cad02446bf19b9b25f9ab4e4209fffac05046378))
* **harness:** show the reviewer what a pull request is for ([#191](https://github.com/matchwire/matchwire/issues/191)) ([f48a39d](https://github.com/matchwire/matchwire/commit/f48a39d0b9f8995473ddf5028f3a29401795a227))

## [0.18.0](https://github.com/matchwire/matchwire/compare/v0.17.0...v0.18.0) (2027-01-02)


### Features

* **jobs:** validate and store private candidate documents ([#176](https://github.com/matchwire/matchwire/issues/176)) ([d88eb1a](https://github.com/matchwire/matchwire/commit/d88eb1a7bf47c1600476234a28571aeafa3aef0a))
* **mcp:** let candidates add a private file through their AI ([#177](https://github.com/matchwire/matchwire/issues/177)) ([7514d0a](https://github.com/matchwire/matchwire/commit/7514d0a546684bed28f0bc3595e4714a1a079b1f))


### Bug Fixes

* **mcp:** leave jobs that refuse new interest out of recommendations ([#190](https://github.com/matchwire/matchwire/issues/190)) ([9f58e9c](https://github.com/matchwire/matchwire/commit/9f58e9c7999a435476221e2489e69e9864542b17))

## [0.17.0](https://github.com/matchwire/matchwire/compare/v0.16.0...v0.17.0) (2027-01-02)


### Features

* **db:** let interest shown again after a withdrawal reach the company ([#183](https://github.com/matchwire/matchwire/issues/183)) ([dc183a2](https://github.com/matchwire/matchwire/commit/dc183a294b07caae771a6362e6cf972a5f1dd3dc))
* **web:** let a person show interest again after withdrawing from a selection ([#184](https://github.com/matchwire/matchwire/issues/184)) ([b2133de](https://github.com/matchwire/matchwire/commit/b2133ded03930af5382c8e4b624b91980acef058))

## [0.16.0](https://github.com/matchwire/matchwire/compare/v0.15.0...v0.16.0) (2027-01-02)


### Features

* **web:** rebuild the AI connection consent screen ([#179](https://github.com/matchwire/matchwire/issues/179)) ([56b242b](https://github.com/matchwire/matchwire/commit/56b242b83c72c738b8941d0174b1f86d88a488e7))

## [0.15.0](https://github.com/matchwire/matchwire/compare/v0.14.19...v0.15.0) (2027-01-02)


### Features

* **mcp:** let candidates remove matching exclusions through their AI ([#171](https://github.com/matchwire/matchwire/issues/171)) ([9669109](https://github.com/matchwire/matchwire/commit/966910993cd445b2d2b94f97d71c6552ed78e47f))


### Bug Fixes

* **harness:** distinguish conditional actions from ordered steps ([#173](https://github.com/matchwire/matchwire/issues/173)) ([a6fb4fd](https://github.com/matchwire/matchwire/commit/a6fb4fd6e8ef2ed0c32e56e3aba0b6692004e123))

## [0.14.19](https://github.com/matchwire/matchwire/compare/v0.14.18...v0.14.19) (2027-01-02)


### Bug Fixes

* **harness:** make the update reader reproduce a failed check before it declines ([#165](https://github.com/matchwire/matchwire/issues/165)) ([69f3c65](https://github.com/matchwire/matchwire/commit/69f3c6559a5b6f97d5810c9412de8a6b42f1012f))
* **mcp:** accept candidate tokens for talent pools and evaluations ([#167](https://github.com/matchwire/matchwire/issues/167)) ([892df47](https://github.com/matchwire/matchwire/commit/892df47d9529951563f3a5d4894bcf1ed05fd812))
* **web:** show private job notes when staff review candidates ([#164](https://github.com/matchwire/matchwire/issues/164)) ([41e87a7](https://github.com/matchwire/matchwire/commit/41e87a71d6b498b1a8ea1eed60b8225434e3efd3))

## [0.14.18](https://github.com/matchwire/matchwire/compare/v0.14.17...v0.14.18) (2027-01-02)


### Performance Improvements

* **backend:** compress successful MCP tool lists with gzip ([#163](https://github.com/matchwire/matchwire/issues/163)) ([25a25e3](https://github.com/matchwire/matchwire/commit/25a25e3f0ca1bbbac867315fededf2ef4c7f03be))

## [0.14.17](https://github.com/matchwire/matchwire/compare/v0.14.16...v0.14.17) (2027-01-02)


### Bug Fixes

* **backend:** check bearer credential limits before authentication ([#161](https://github.com/matchwire/matchwire/issues/161)) ([36257b4](https://github.com/matchwire/matchwire/commit/36257b4920bf4cd8eedd923b753f1df377fd40de))
* **db:** show progress on proposed terms in talent pools ([#159](https://github.com/matchwire/matchwire/issues/159)) ([a8fba9e](https://github.com/matchwire/matchwire/commit/a8fba9e6632cccbd79e9e7d21ef928b01ce99d8e))

## [0.14.16](https://github.com/matchwire/matchwire/compare/v0.14.15...v0.14.16) (2027-01-02)


### Bug Fixes

* **harness:** explain how to check an overdue harness update ([#157](https://github.com/matchwire/matchwire/issues/157)) ([8ea4425](https://github.com/matchwire/matchwire/commit/8ea442526d1be361ea1591694f081f552ddf5699))

## [0.14.15](https://github.com/matchwire/matchwire/compare/v0.14.14...v0.14.15) (2027-01-02)


### Bug Fixes

* **db:** prevent overlapping interview confirmations ([#148](https://github.com/matchwire/matchwire/issues/148)) ([0d12d7c](https://github.com/matchwire/matchwire/commit/0d12d7cb934a41036f6dd96e3ab20692b69c9eb1))
* **db:** suggest common interview times and skip busy proposals ([#149](https://github.com/matchwire/matchwire/issues/149)) ([80d3ea8](https://github.com/matchwire/matchwire/commit/80d3ea8cad1508356da0204a7b7e0caa4f79ca47))
* **harness:** ground reviews and diagnostics in current rules ([#153](https://github.com/matchwire/matchwire/issues/153)) ([79e0593](https://github.com/matchwire/matchwire/commit/79e05939e0f716fca8ee63aef45959158d8266ff))

## [0.14.14](https://github.com/matchwire/matchwire/compare/v0.14.13...v0.14.14) (2027-01-02)


### Bug Fixes

* **jobs:** show the current employer name after a rename ([#147](https://github.com/matchwire/matchwire/issues/147)) ([9d40fee](https://github.com/matchwire/matchwire/commit/9d40fee8839a2297dc55114191aa8040a15df889))

## [0.14.13](https://github.com/matchwire/matchwire/compare/v0.14.12...v0.14.13) (2027-01-02)


### Bug Fixes

* **web:** let staff reach every member of a talent pool ([#144](https://github.com/matchwire/matchwire/issues/144)) ([566c675](https://github.com/matchwire/matchwire/commit/566c67596119ca38e24ef45352d4c840d4a3bd22))

## [0.14.12](https://github.com/matchwire/matchwire/compare/v0.14.11...v0.14.12) (2027-01-02)


### Bug Fixes

* **mcp:** distinguish selections that ended before they began ([#143](https://github.com/matchwire/matchwire/issues/143)) ([d06988e](https://github.com/matchwire/matchwire/commit/d06988e22337dd675236261840ed3a57cfc3477c))

## [0.14.11](https://github.com/matchwire/matchwire/compare/v0.14.10...v0.14.11) (2027-01-02)


### Bug Fixes

* let candidates and staff open every page in Decisions ([#141](https://github.com/matchwire/matchwire/issues/141)) ([63f7a00](https://github.com/matchwire/matchwire/commit/63f7a006d95f6d61166df4a44231c66b83c2ffaf))
* notify candidates when they receive a sharing request ([#139](https://github.com/matchwire/matchwire/issues/139)) ([4a22b2f](https://github.com/matchwire/matchwire/commit/4a22b2f1daf04318752b995a84f5545610f8281f))

## [0.14.10](https://github.com/matchwire/matchwire/compare/v0.14.9...v0.14.10) (2027-01-01)


### Bug Fixes

* exclude paused jobs before counting and paging search results ([#136](https://github.com/matchwire/matchwire/issues/136)) ([2704bab](https://github.com/matchwire/matchwire/commit/2704bab724afc6c70b7481e3448d8a3f6863b78d))
* honor job pauses when candidates and companies respond ([#135](https://github.com/matchwire/matchwire/issues/135)) ([9c7639c](https://github.com/matchwire/matchwire/commit/9c7639c0b3c5e980521bd4006e4c2b441d9f5ecc))

## [0.14.9](https://github.com/matchwire/matchwire/compare/v0.14.8...v0.14.9) (2027-01-01)


### Bug Fixes

* clarify when candidates can get selection notifications ([#133](https://github.com/matchwire/matchwire/issues/133)) ([7392b06](https://github.com/matchwire/matchwire/commit/7392b06ff6438fe9471d8f8143bb068bb0cdd021))

## [0.14.8](https://github.com/matchwire/matchwire/compare/v0.14.7...v0.14.8) (2027-01-01)


### Bug Fixes

* **db:** date interview events when the company confirms each slot ([#131](https://github.com/matchwire/matchwire/issues/131)) ([d59c383](https://github.com/matchwire/matchwire/commit/d59c3832c9430f44209f6f2144af152747af62cb))

## [0.14.7](https://github.com/matchwire/matchwire/compare/v0.14.6...v0.14.7) (2027-01-01)


### Bug Fixes

* **db:** answer delegated interview proposals on agreed terms ([#128](https://github.com/matchwire/matchwire/issues/128)) ([bb05fcb](https://github.com/matchwire/matchwire/commit/bb05fcbd357310bb6502384b409840291a2861c1))

## [0.14.6](https://github.com/matchwire/matchwire/compare/v0.14.5...v0.14.6) (2027-01-01)


### Bug Fixes

* explain how candidates can reply to job offers ([#127](https://github.com/matchwire/matchwire/issues/127)) ([925dc3b](https://github.com/matchwire/matchwire/commit/925dc3b3e812483986195cf5a7dac310d516bb7b))

## [0.14.5](https://github.com/matchwire/matchwire/compare/v0.14.4...v0.14.5) (2027-01-01)


### Bug Fixes

* **db:** protect account deletion when either side ends a selection ([#124](https://github.com/matchwire/matchwire/issues/124)) ([ea22ff3](https://github.com/matchwire/matchwire/commit/ea22ff33bc22ddce496d90b9192f1ee34b607bc7))
* let staff propose new terms after selection ends ([#123](https://github.com/matchwire/matchwire/issues/123)) ([7a79289](https://github.com/matchwire/matchwire/commit/7a7928914a2591572637131bc937ac070dc18b45))

## [0.14.4](https://github.com/matchwire/matchwire/compare/v0.14.3...v0.14.4) (2027-01-01)


### Bug Fixes

* **db:** preserve selection counts after candidate erasure ([#121](https://github.com/matchwire/matchwire/issues/121)) ([f3fd540](https://github.com/matchwire/matchwire/commit/f3fd54092dcfbbb43a66db021afe5addb30eb4fb))

## [0.14.3](https://github.com/matchwire/matchwire/compare/v0.14.2...v0.14.3) (2027-01-01)


### Bug Fixes

* **mcp:** flag tools that can change existing records ([#120](https://github.com/matchwire/matchwire/issues/120)) ([c4ad898](https://github.com/matchwire/matchwire/commit/c4ad8983cdb69a1578fb29c4afab75ac24f332df))
* **notifications:** check the candidate account before each push ([#113](https://github.com/matchwire/matchwire/issues/113)) ([47ef055](https://github.com/matchwire/matchwire/commit/47ef05524a087be7886f259dd3a087742f2bb732))

## [0.14.2](https://github.com/matchwire/matchwire/compare/v0.14.1...v0.14.2) (2027-01-01)


### Bug Fixes

* **mcp:** advertise token renewal only at the authorization server ([#110](https://github.com/matchwire/matchwire/issues/110)) ([6a60848](https://github.com/matchwire/matchwire/commit/6a60848712b9f39518bb1dbb27a16aa0d83a13cc))
* **mcp:** exclude a retired staff notification from personal webhook filters ([#106](https://github.com/matchwire/matchwire/issues/106)) ([9c2f175](https://github.com/matchwire/matchwire/commit/9c2f17542fb9c3baa7ad1939a48452e7f1a13ac4))
* **mcp:** explain when interest tools omit a response ([#109](https://github.com/matchwire/matchwire/issues/109)) ([9178398](https://github.com/matchwire/matchwire/commit/9178398b05e51fc1e8da3003c105e0a576fa96db))
* **web:** explain how to retry a reply draft when consent is missing ([#112](https://github.com/matchwire/matchwire/issues/112)) ([21eb3f6](https://github.com/matchwire/matchwire/commit/21eb3f6fc48bede77e0da30012040e6e256e2fe1))

## [0.14.1](https://github.com/matchwire/matchwire/compare/v0.14.0...v0.14.1) (2027-01-01)


### Bug Fixes

* **web:** keep choices consistent while the page loads ([#108](https://github.com/matchwire/matchwire/issues/108)) ([fdc4be8](https://github.com/matchwire/matchwire/commit/fdc4be87c1080fcde3ca16dd8ce8a0ffa9924730))

## [0.14.0](https://github.com/matchwire/matchwire/compare/v0.13.1...v0.14.0) (2027-01-01)


### Features

* **web:** let people connect an AI for viewing only ([#99](https://github.com/matchwire/matchwire/issues/99)) ([b1437a6](https://github.com/matchwire/matchwire/commit/b1437a64326a25b0742e55368f6d2d184f22b21d))


### Bug Fixes

* **db:** keep declines when occupation preferences stay empty ([#100](https://github.com/matchwire/matchwire/issues/100)) ([2839106](https://github.com/matchwire/matchwire/commit/28391065494729818028ded7853a8693c21c0c1f))
* **jobs:** roll back failed publication and duplication ([#97](https://github.com/matchwire/matchwire/issues/97)) ([eec4eeb](https://github.com/matchwire/matchwire/commit/eec4eeb3bb41c51a163a68c12bc9204a756632c6))
* **web:** keep search edits and respect navigation while results load ([#98](https://github.com/matchwire/matchwire/issues/98)) ([d413f79](https://github.com/matchwire/matchwire/commit/d413f79118ebf87605ad96a30ca92dac862d115b))

## [0.13.1](https://github.com/matchwire/matchwire/compare/v0.13.0...v0.13.1) (2027-01-01)


### Bug Fixes

* **profile:** normalize candidate display names on save ([#95](https://github.com/matchwire/matchwire/issues/95)) ([7cf6ca3](https://github.com/matchwire/matchwire/commit/7cf6ca3400777bd153bd15d30cd7e7d44e583c80))

## [0.13.0](https://github.com/matchwire/matchwire/compare/v0.12.2...v0.13.0) (2027-01-01)


### Features

* **report:** let staff review a draft after confirming an interview ([#91](https://github.com/matchwire/matchwire/issues/91)) ([ff3caf0](https://github.com/matchwire/matchwire/commit/ff3caf0f0a977534a58cf220aca39d101dfc84c5))

## [0.12.2](https://github.com/matchwire/matchwire/compare/v0.12.1...v0.12.2) (2027-01-01)


### Bug Fixes

* **db:** respect exclusions when answering proposed terms ([#86](https://github.com/matchwire/matchwire/issues/86)) ([08df3d3](https://github.com/matchwire/matchwire/commit/08df3d30273977a4b75fa86f72e42b9c33eb8ece))
* **i18n:** use the Chinese list names for evaluation requests ([#89](https://github.com/matchwire/matchwire/issues/89)) ([24025d3](https://github.com/matchwire/matchwire/commit/24025d338488b499a9719dc10bf05d520c224e1d))

## [0.12.1](https://github.com/matchwire/matchwire/compare/v0.12.0...v0.12.1) (2027-01-01)


### Bug Fixes

* **db:** update application times after interview actions ([#84](https://github.com/matchwire/matchwire/issues/84)) ([87f89b7](https://github.com/matchwire/matchwire/commit/87f89b76cfffd64e084a2906f895ebb428e68ff5))
* **evals:** accept spaces before Japanese counters and reject numeric suffixes ([#83](https://github.com/matchwire/matchwire/issues/83)) ([c3d9bd8](https://github.com/matchwire/matchwire/commit/c3d9bd849a86949bd79ce9532e464bea6ba602af))

## [0.12.0](https://github.com/matchwire/matchwire/compare/v0.11.0...v0.12.0) (2027-01-01)


### ⚠ BREAKING CHANGES

* **schema:** The schema package no longer exports employmentSchema or EMPLOYMENT_VERSION. The three employment schema URLs now return 404.

### Bug Fixes

* **observability:** close answered uploads that pause during shutdown ([#82](https://github.com/matchwire/matchwire/issues/82)) ([998fd21](https://github.com/matchwire/matchwire/commit/998fd2168d66a297ff06c777cd5eaa7cfe0e3f9d))


### Code Refactoring

* **schema:** retire the employment document and validate hires on write ([#79](https://github.com/matchwire/matchwire/issues/79)) ([61df779](https://github.com/matchwire/matchwire/commit/61df779cb074bcb8e87883e63e3c8b7fe504add9))

## [0.11.0](https://github.com/matchwire/matchwire/compare/v0.10.0...v0.11.0) (2027-01-01)


### Features

* **harness:** delete a scheduled task that no definition needs ([#75](https://github.com/matchwire/matchwire/issues/75)) ([3579de2](https://github.com/matchwire/matchwire/commit/3579de2605744a4422489dc025f8caf785e69cf4))


### Bug Fixes

* **db:** name excluded terms only when they are proposed alone ([#76](https://github.com/matchwire/matchwire/issues/76)) ([b180848](https://github.com/matchwire/matchwire/commit/b18084845a33848430f43205b734b8e02754991c))
* **harness:** repeat the start record of a repair run after an old checkout is synced ([#70](https://github.com/matchwire/matchwire/issues/70)) ([253db10](https://github.com/matchwire/matchwire/commit/253db101a065d12ffcc0dd2a686944449c938817))
* **vc:** stop reading an external response at its size cap ([#73](https://github.com/matchwire/matchwire/issues/73)) ([e4b6741](https://github.com/matchwire/matchwire/commit/e4b6741c76fa82573f601a7fb01eaf47cb40ff00))

## [0.10.0](https://github.com/matchwire/matchwire/compare/v0.9.0...v0.10.0) (2027-01-01)


### Features

* **harness:** pause a scheduled task whose definition is gone ([#69](https://github.com/matchwire/matchwire/issues/69)) ([d04ba73](https://github.com/matchwire/matchwire/commit/d04ba732e2204958f13471c24d2b4953fe3978e8))


### Bug Fixes

* **harness:** hold a stack that waits for a review conversation ([#68](https://github.com/matchwire/matchwire/issues/68)) ([c149abe](https://github.com/matchwire/matchwire/commit/c149abe7716f5390919615e9fa59e6d262e14e53))

## [0.9.0](https://github.com/matchwire/matchwire/compare/v0.8.1...v0.9.0) (2027-01-01)


### ⚠ BREAKING CHANGES

* **harness:** harness.config.mjs no longer accepts the key filing, and the package no longer holds loop-issues, next, seed-issue, seed-project, group-issues, prd and file-main-reds.

### Features

* **harness:** file the failures on main from CI without a model ([#59](https://github.com/matchwire/matchwire/issues/59)) ([142beec](https://github.com/matchwire/matchwire/commit/142beec0e326467a934c5c563b9daadfe02972a3))
* **harness:** keep only what delivers one issue ([#61](https://github.com/matchwire/matchwire/issues/61)) ([d3710fc](https://github.com/matchwire/matchwire/commit/d3710fcca6e16daeb7bffcff639227d57fbc2e21))
* **mcp:** let a connected AI read and set the reply draft consent ([#50](https://github.com/matchwire/matchwire/issues/50)) ([beeb63c](https://github.com/matchwire/matchwire/commit/beeb63c60dddb2149ce163a7ff32b23c03a7c5ee))
* **messaging:** send a company's messages to the model provider only after consent ([#35](https://github.com/matchwire/matchwire/issues/35)) ([f1a1b9d](https://github.com/matchwire/matchwire/commit/f1a1b9db988aabf3cdc359d3c33e5a05cb69d47b))
* **web:** let a candidate turn reply drafts on and off in the settings ([#36](https://github.com/matchwire/matchwire/issues/36)) ([7a6e57c](https://github.com/matchwire/matchwire/commit/7a6e57c7a461f1a8baa3cd2a382d38d3eeef73bd))
* **web:** show the reply draft notice in the chat before the first draft ([#37](https://github.com/matchwire/matchwire/issues/37)) ([7453aa7](https://github.com/matchwire/matchwire/commit/7453aa7642807f4eea54b319aff7bc03a6e73911))


### Bug Fixes

* **ci:** judge a release by the lines that release-please writes ([#67](https://github.com/matchwire/matchwire/issues/67)) ([9614205](https://github.com/matchwire/matchwire/commit/9614205b9782f3f74cb8b446eef0267f863a0d78))
* **notifications:** send a staff notice to the sign-in of its own company ([#62](https://github.com/matchwire/matchwire/issues/62)) ([75ae362](https://github.com/matchwire/matchwire/commit/75ae362138a8eb0c1f74084b015a4054d8b8c554))

## [0.8.1](https://github.com/matchwire/matchwire/compare/v0.8.0...v0.8.1) (2027-01-01)


### Bug Fixes

* **harness:** take a reservation's parent from origin's own answer ([#54](https://github.com/matchwire/matchwire/issues/54)) ([93c0a90](https://github.com/matchwire/matchwire/commit/93c0a9015786984ae11303b1e2731104a721dbb1))

## [0.8.0](https://github.com/matchwire/matchwire/compare/v0.7.1...v0.8.0) (2027-01-01)


### Features

* **harness:** mark a waiting issue by its Start date alone ([#57](https://github.com/matchwire/matchwire/issues/57)) ([6c1d995](https://github.com/matchwire/matchwire/commit/6c1d995d9f8ddcca19dd2c1988d27a0959a74354))

## [0.7.1](https://github.com/matchwire/matchwire/compare/v0.7.0...v0.7.1) (2027-01-01)


### Bug Fixes

* **notifications:** read a message's facts from the organization it is about ([#55](https://github.com/matchwire/matchwire/issues/55)) ([5c85b2b](https://github.com/matchwire/matchwire/commit/5c85b2bc15b3760a9ecd3ee79a06d362b9a02895))

## [0.7.0](https://github.com/matchwire/matchwire/compare/v0.6.0...v0.7.0) (2027-01-01)


### Features

* **harness:** take any GitHub issue URL as the scope of a run ([#46](https://github.com/matchwire/matchwire/issues/46)) ([afc3138](https://github.com/matchwire/matchwire/commit/afc31383202bd39b6720776b446ffd0251cd974b))


### Bug Fixes

* **web:** fold an interview slot label in the staff thread and the overlap button ([#52](https://github.com/matchwire/matchwire/issues/52)) ([707d080](https://github.com/matchwire/matchwire/commit/707d080fd5a50b68d6aa32f29d632033fd0bc1a4))

## [0.6.0](https://github.com/matchwire/matchwire/compare/v0.5.0...v0.6.0) (2027-01-01)


### Features

* **harness:** let a done line name a pull request of a sibling repository ([#48](https://github.com/matchwire/matchwire/issues/48)) ([8e3c4be](https://github.com/matchwire/matchwire/commit/8e3c4befa565afafc7d6e27e4223dd7ea613007e))

## [0.5.0](https://github.com/matchwire/matchwire/compare/v0.4.0...v0.5.0) (2027-01-01)


### Features

* **pipeline:** record a return or transfer with the new hire ([#25](https://github.com/matchwire/matchwire/issues/25)) ([4d9a473](https://github.com/matchwire/matchwire/commit/4d9a47380b4bbc875114dd18fd664f5208d8bc65))

## [0.4.0](https://github.com/matchwire/matchwire/compare/v0.3.1...v0.4.0) (2027-01-01)


### Features

* **harness:** keep an issue's state in its GitHub issue status ([#43](https://github.com/matchwire/matchwire/issues/43)) ([3fd7e4b](https://github.com/matchwire/matchwire/commit/3fd7e4be834c7d02ce2cd0f9195ad9bfd14296ef))

## [0.3.1](https://github.com/matchwire/matchwire/compare/v0.3.0...v0.3.1) (2027-01-01)


### Bug Fixes

* **search:** suggest only skills that a recruiting job lists ([#33](https://github.com/matchwire/matchwire/issues/33)) ([cd43754](https://github.com/matchwire/matchwire/commit/cd437545e59c4a4bec7b5a3c370e5598b3d87210))

## [0.3.0](https://github.com/matchwire/matchwire/compare/v0.2.0...v0.3.0) (2027-01-01)


### Features

* **db:** send added notification kinds by email and push ([#27](https://github.com/matchwire/matchwire/issues/27)) ([b2d47fa](https://github.com/matchwire/matchwire/commit/b2d47fa292ffcc86eb59b9b6e4b21bc53c15ce7c))
* **jobs:** render email and push for added notification kinds ([#28](https://github.com/matchwire/matchwire/issues/28)) ([b736be8](https://github.com/matchwire/matchwire/commit/b736be8f1e58ad07c5847c1f00fbf683a40a5293))
* **schema:** let an added notification kind say how it is sent ([#26](https://github.com/matchwire/matchwire/issues/26)) ([3a5f512](https://github.com/matchwire/matchwire/commit/3a5f512cfc79b8fef7f14c553568c9b0fcce0503))
* **web:** show a module's notification lines in staff settings ([#29](https://github.com/matchwire/matchwire/issues/29)) ([98b05b4](https://github.com/matchwire/matchwire/commit/98b05b41d0f90cf6a4ceca4f9dab99260d2a5daa))


### Bug Fixes

* **web:** fold the candidate's interview slot button inside its row ([#32](https://github.com/matchwire/matchwire/issues/32)) ([46d1f5d](https://github.com/matchwire/matchwire/commit/46d1f5d4fadaa8d2bf0a0a2a6fa13d765bb97ae9))

## [0.2.0](https://github.com/matchwire/matchwire/compare/v0.1.0...v0.2.0) (2026-12-31)


### Features

* **harness:** run the loop on a GitHub milestone ([#14](https://github.com/matchwire/matchwire/issues/14)) ([6d978a4](https://github.com/matchwire/matchwire/commit/6d978a40575c95e3bdfd3e68f9d756598f6ccd0d))


### Bug Fixes

* **jobs:** extract an imported page's text in time that follows its size ([#20](https://github.com/matchwire/matchwire/issues/20)) ([fe854b6](https://github.com/matchwire/matchwire/commit/fe854b6da9c3f648df83bd456889f39955634c2a))

## 0.1.0

Initial community release of Matchwire.
