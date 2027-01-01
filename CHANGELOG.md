# Changelog

## [0.20.0](https://github.com/boadij/pi-bots/compare/v0.19.0...v0.20.0) (2027-01-01)


### Features

* **telegram:** automate shared sessions and manage topic permissions and cleanup ([#218](https://github.com/boadij/pi-bots/issues/218)) ([f9e14d3](https://github.com/boadij/pi-bots/commit/f9e14d3668359b4e1b03c1fa8b369fea0021ae8a))
* **telegram:** sync topic names and support opt-in cleanup on quit ([#220](https://github.com/boadij/pi-bots/issues/220)) ([0a9bdac](https://github.com/boadij/pi-bots/commit/0a9bdacdae75cf8d3366379fbd849c33a428e50f))


### Fixes

* **telegram:** align shared topic status with other providers ([#221](https://github.com/boadij/pi-bots/issues/221)) ([fde7166](https://github.com/boadij/pi-bots/commit/fde7166939dd4188cc6d5b0156463177500ccfe6))

## [0.19.0](https://github.com/boadij/pi-bots/compare/v0.18.0...v0.19.0) (2026-12-29)


### Features

* open provider settings from native Pi commands ([#210](https://github.com/boadij/pi-bots/issues/210)) ([b3f95d9](https://github.com/boadij/pi-bots/commit/b3f95d9c4640cb223f7c9e6e35444997fa6841d4))
* **telegram:** connect shared bots through private session topics ([#213](https://github.com/boadij/pi-bots/issues/213)) ([22d44b4](https://github.com/boadij/pi-bots/commit/22d44b43798546cbc02f03b252d64ec61661f0b8))
* **telegram:** show session activity in opted-in private topics ([#214](https://github.com/boadij/pi-bots/issues/214)) ([0901871](https://github.com/boadij/pi-bots/commit/09018714d0525702b97e84155b5c7e8fc330f73e))


### Other Changes

* **deps:** update dependency oxlint to v1.100.0 ([#209](https://github.com/boadij/pi-bots/issues/209)) ([5ccc40e](https://github.com/boadij/pi-bots/commit/5ccc40e10870013577f078e789fb1d816d5bab16))

## [0.18.0](https://github.com/boadij/pi-bots/compare/v0.17.0...v0.18.0) (2026-12-27)


### Features

* unify bot management and save GitHub bot registrations ([#205](https://github.com/boadij/pi-bots/issues/205)) ([e1b0a44](https://github.com/boadij/pi-bots/commit/e1b0a4483084593aa8fbc5fbbc956786fb0a8b70)), refs [#182](https://github.com/boadij/pi-bots/issues/182) [#147](https://github.com/boadij/pi-bots/issues/147)


### Fixes

* **github:** persist bounded delivery feedback recovery ([#204](https://github.com/boadij/pi-bots/issues/204)) ([6cd882d](https://github.com/boadij/pi-bots/commit/6cd882d71720cfd6b57ce191030f1b3a9d847704))


### Refactoring

* derive bot activity from Pi session execution ([#203](https://github.com/boadij/pi-bots/issues/203)) ([e174fbc](https://github.com/boadij/pi-bots/commit/e174fbcdc61698241b6f5cf2bc8366ed590598c4)), refs [#191](https://github.com/boadij/pi-bots/issues/191)


### Other Changes

* **deps:** update pi sdk to v1.12.0 ([#201](https://github.com/boadij/pi-bots/issues/201)) ([93a945e](https://github.com/boadij/pi-bots/commit/93a945e6a3713af98c0f9f975df3382eff3c517f))

## [0.17.0](https://github.com/boadij/pi-bots/compare/v0.16.0...v0.17.0) (2026-12-24)


### Features

* expand bot names, soften avatar backgrounds and add shuffle ([#200](https://github.com/boadij/pi-bots/issues/200)) ([ae9cf52](https://github.com/boadij/pi-bots/commit/ae9cf5264ac6c24f9ac288ce6f62a189cdfd4683))


### Fixes

* check actual bot storage parent and explain owner mismatch ([6adec29](https://github.com/boadij/pi-bots/commit/6adec29b1599fde2424face7d33df222f363d47b))
* respect operator-managed bot profile permissions ([6f853d2](https://github.com/boadij/pi-bots/commit/6f853d26ae2780495b9c66dd7c77b5b984cd7f73))
* respect operator-managed bot profile permissions ([#199](https://github.com/boadij/pi-bots/issues/199)) ([4ead8cd](https://github.com/boadij/pi-bots/commit/4ead8cd21a20479ae72cc4840b7f8105b2455ffe))
* support private-parent bot storage and explain storage failures ([fcf5186](https://github.com/boadij/pi-bots/commit/fcf5186b5a05f1795e3e59a68e5359467f0ca91c))


### Refactoring

* trim expanded bot storage diagnostics and duplicate tests ([df19576](https://github.com/boadij/pi-bots/commit/df1957681c40371b5395fb9efb2064c46eccd2b0))


### Documentation

* restore AGENTS.md code map to main ([d1d7f9d](https://github.com/boadij/pi-bots/commit/d1d7f9dd554bd5845bebf9e0e47f82d18e282e86))


### Other Changes

* **deps:** update dependency oxlint to v1.99.0 ([#194](https://github.com/boadij/pi-bots/issues/194)) ([8643a51](https://github.com/boadij/pi-bots/commit/8643a51b7aaab67b976310f37298cc4d9d7e89ba))
* **deps:** update pi sdk to v1.11.0 ([#196](https://github.com/boadij/pi-bots/issues/196)) ([84e0082](https://github.com/boadij/pi-bots/commit/84e008259edffcd496a1d2c1293418cd5e1fdeb7))

## [0.16.0](https://github.com/boadij/pi-bots/compare/v0.15.1...v0.16.0) (2026-12-20)


### Features

* generate environment-aware bot avatars ([#187](https://github.com/boadij/pi-bots/issues/187)) ([e65f219](https://github.com/boadij/pi-bots/commit/e65f219893ebb4ba01d79420509e1cc4b6799134))
* keep bots connected across Pi session switches ([#185](https://github.com/boadij/pi-bots/issues/185)) ([3d73b27](https://github.com/boadij/pi-bots/commit/3d73b27e7d2374bc8daf7816b81e80a5c225399c))


### Fixes

* **deps:** update dependency undici to v8.14.1 ([#189](https://github.com/boadij/pi-bots/issues/189)) ([e1acba3](https://github.com/boadij/pi-bots/commit/e1acba382a17550e5a724a9caba6f7f5736492b1))
* provide Undici for Pi-managed Slack installations ([#188](https://github.com/boadij/pi-bots/issues/188)) ([d7c8d63](https://github.com/boadij/pi-bots/commit/d7c8d63b7b327eac98dcb9ffc8e2c8fbd8190dec))
* **settings:** prioritize bot connection and eliminate stale readiness labels ([#190](https://github.com/boadij/pi-bots/issues/190)) ([f07da84](https://github.com/boadij/pi-bots/commit/f07da847649bdb4f6a19f3e934cd0e63064dc8a7)), refs [#180](https://github.com/boadij/pi-bots/issues/180)

## [0.15.1](https://github.com/boadij/pi-bots/compare/v0.15.0...v0.15.1) (2026-12-19)


### Fixes

* **deps:** update npm non-major updates ([#181](https://github.com/boadij/pi-bots/issues/181)) ([9c3dfc6](https://github.com/boadij/pi-bots/commit/9c3dfc6feec1e5e201b1d6da285c81784b91c073))
* guide agents to offer buttons and deliver outcomes to requesters ([#184](https://github.com/boadij/pi-bots/issues/184)) ([370f5af](https://github.com/boadij/pi-bots/commit/370f5af1bc8ffd43ad866cbb2c43d46e8264951f))

## [0.15.0](https://github.com/boadij/pi-bots/compare/v0.14.0...v0.15.0) (2026-12-16)


### Features

* show session-aware bot availability ([#176](https://github.com/boadij/pi-bots/issues/176)) ([52c3960](https://github.com/boadij/pi-bots/commit/52c3960fc775cd27427153737dd0e92c09d9c2a1))


### Fixes

* detect bot availability before transcript creation ([#178](https://github.com/boadij/pi-bots/issues/178)) ([b80661f](https://github.com/boadij/pi-bots/commit/b80661f9900d70da720fb64f4ea5f39ead0c1f58))

## [0.14.0](https://github.com/boadij/pi-bots/compare/v0.13.0...v0.14.0) (2026-12-16)


### Features

* add Discord communication provider ([#171](https://github.com/boadij/pi-bots/issues/171)) ([ba75428](https://github.com/boadij/pi-bots/commit/ba75428e23d7a447d59dd528a51b77b43647723c))
* add Slack provider with automatic bot provisioning ([#173](https://github.com/boadij/pi-bots/issues/173)) ([3f93100](https://github.com/boadij/pi-bots/commit/3f931001fce7cde8568b8ca0c7a48f76f2c35228))
* **settings:** show bot version and remove stale status ([#174](https://github.com/boadij/pi-bots/issues/174)) ([48ae620](https://github.com/boadij/pi-bots/commit/48ae6201201096eb9e71231761ae5b32227bb088))


### Fixes

* **discord:** show bot names in status and settings ([#172](https://github.com/boadij/pi-bots/issues/172)) ([99bcea5](https://github.com/boadij/pi-bots/commit/99bcea5837335a985fed14b827867a9e6fd72e2e))


### Documentation

* establish operator responsibility for deployment compliance ([#168](https://github.com/boadij/pi-bots/issues/168)) ([c2f63f2](https://github.com/boadij/pi-bots/commit/c2f63f221bc1851a0576bb89dabae6168174b4d3))
* redesign documentation around user workflows and effective architecture ([#170](https://github.com/boadij/pi-bots/issues/170)) ([142ebb2](https://github.com/boadij/pi-bots/commit/142ebb24db438dcc396c8e1145871f561074b820))

## [0.13.0](https://github.com/boadij/pi-bots/compare/v0.12.0...v0.13.0) (2026-12-15)


### Features

* deliver incoming messages through native Pi steering ([#164](https://github.com/boadij/pi-bots/issues/164)) ([8128fdc](https://github.com/boadij/pi-bots/commit/8128fdc8d79b4d798d2a6b90b0e588f607e100f3))
* **telegram:** highlight delivered button selections ([#167](https://github.com/boadij/pi-bots/issues/167)) ([873e95b](https://github.com/boadij/pi-bots/commit/873e95bc161d797f51ce510b3f2db6893bddcf3f))


### Tests

* purge redundant and low-signal regression tests ([#166](https://github.com/boadij/pi-bots/issues/166)) ([4083620](https://github.com/boadij/pi-bots/commit/40836202810f1886dfeb8951fecff78c2d4c07c2))

## [0.12.0](https://github.com/boadij/pi-bots/compare/v0.11.0...v0.12.0) (2026-12-15)


### Features

* streamline bot status, recovery and configuration ([#143](https://github.com/boadij/pi-bots/issues/143)) ([a7584fb](https://github.com/boadij/pi-bots/commit/a7584fb8eaf73f061370f4d2f81a14ae3b820a77)), refs [#141](https://github.com/boadij/pi-bots/issues/141)
* **telegram:** enrich agent identity and relationship context ([#134](https://github.com/boadij/pi-bots/issues/134)) ([0bd774e](https://github.com/boadij/pi-bots/commit/0bd774e99c0f2bd8d04c4a74e405fe1be5a42234))
* **telegram:** generate deterministic bot avatars ([#156](https://github.com/boadij/pi-bots/issues/156)) ([7f87d79](https://github.com/boadij/pi-bots/commit/7f87d7974b1bd2e974d554612186b5ca14f1f16b))
* **telegram:** move bots between active sessions ([#136](https://github.com/boadij/pi-bots/issues/136)) ([cf0c366](https://github.com/boadij/pi-bots/commit/cf0c3664862f05dc9af08216273ad3d5aa2ee73b))
* **telegram:** persist bot-owned configuration across sessions ([#145](https://github.com/boadij/pi-bots/issues/145)) ([76a8d37](https://github.com/boadij/pi-bots/commit/76a8d379b2da25863406073a387a9186afed4236))
* **telegram:** prefer verified bot display names in the TUI ([#163](https://github.com/boadij/pi-bots/issues/163)) ([9194dad](https://github.com/boadij/pi-bots/commit/9194dadf4e6afd70c2cef2a12f9359611ddbb916))
* **telegram:** refine generated bot avatars with pastel backgrounds ([#157](https://github.com/boadij/pi-bots/issues/157)) ([c057704](https://github.com/boadij/pi-bots/commit/c057704b1cfae8c17a7c5129bbfdddfbb18ceb10))
* **telegram:** simplify operator-managed group reception ([#132](https://github.com/boadij/pi-bots/issues/132)) ([b6bd242](https://github.com/boadij/pi-bots/commit/b6bd242325c55413e369094d0068b72b7676b8a4))
* **telegram:** strengthen avatar pastel backgrounds ([#161](https://github.com/boadij/pi-bots/issues/161)) ([41edb81](https://github.com/boadij/pi-bots/commit/41edb81cccaff201c889d18a901386e3a640d306))


### Fixes

* route external responses through bot_send ([#160](https://github.com/boadij/pi-bots/issues/160)) ([4f0d2d0](https://github.com/boadij/pi-bots/commit/4f0d2d03ef76288e57a5043d928d0062d2339315))
* **telegram:** give registration link more visual spacing ([#159](https://github.com/boadij/pi-bots/issues/159)) ([3660318](https://github.com/boadij/pi-bots/commit/3660318f248a5fd2933d1153b0aacc7fca359b7e))
* **telegram:** prefill managed bot registration links ([#158](https://github.com/boadij/pi-bots/issues/158)) ([0ee0424](https://github.com/boadij/pi-bots/commit/0ee04240f4a7fcdd52282f1472226116745cec43))
* **telegram:** preserve communication during bot replacement ([#152](https://github.com/boadij/pi-bots/issues/152)) ([3e19abf](https://github.com/boadij/pi-bots/commit/3e19abfce749f6bbf508bc34edcd1f2272b25f7a))
* **telegram:** put bot nickname first in display name ([#162](https://github.com/boadij/pi-bots/issues/162)) ([6cc15f6](https://github.com/boadij/pi-bots/commit/6cc15f61989484e87eb21bb0858af83bcae0463f))
* **ui:** simplify dialogs and compact settings on narrow terminals ([#154](https://github.com/boadij/pi-bots/issues/154)) ([6f9f250](https://github.com/boadij/pi-bots/commit/6f9f250edd02fe549ba2aa991263ef53a15e2c37))


### Performance

* eliminate redundant communication and persistence overhead ([#139](https://github.com/boadij/pi-bots/issues/139)) ([ef90ee6](https://github.com/boadij/pi-bots/commit/ef90ee68f2245172117d0401bf6e5b21acfbceed))


### Documentation

* establish cross-provider parity as a foundational principle ([#146](https://github.com/boadij/pi-bots/issues/146)) ([9feb825](https://github.com/boadij/pi-bots/commit/9feb8252c178ed340128cf93ee7926cf2e4b8ade))
* establish seamless UX as a foundational principle ([#135](https://github.com/boadij/pi-bots/issues/135)) ([cf321f1](https://github.com/boadij/pi-bots/commit/cf321f19595aa7e6e720df4d803bec74c1a2a7d0))
* prioritize eliminating repetitive UX interactions ([#137](https://github.com/boadij/pi-bots/issues/137)) ([543db6a](https://github.com/boadij/pi-bots/commit/543db6a9460880817eb71418a21536f6ae77d135))
* require adaptive interfaces for constrained displays ([#153](https://github.com/boadij/pi-bots/issues/153)) ([7289a0f](https://github.com/boadij/pi-bots/commit/7289a0fdaf1be32e3f572556368a8a54d9587c4f))


### Tests

* eliminate redundant coverage and real-time waits ([#140](https://github.com/boadij/pi-bots/issues/140)) ([04c0415](https://github.com/boadij/pi-bots/commit/04c041529a8949141873f723f91d5f2f5bcdfe63))


### Other Changes

* **deps:** update dependency oxlint to v1.98.0 ([#88](https://github.com/boadij/pi-bots/issues/88)) ([db40c97](https://github.com/boadij/pi-bots/commit/db40c9769e4eeb54d6a5f73b998ffcb210875094))

## [0.11.0](https://github.com/boadij/pi-bots/compare/v0.10.0...v0.11.0) (2026-12-13)


### ⚠ BREAKING CHANGES

* unify conversation publication with bot_send ([#118](https://github.com/boadij/pi-bots/issues/118))

### Features

* **github:** deliver incremental conversation context ([#126](https://github.com/boadij/pi-bots/issues/126)) ([05453b9](https://github.com/boadij/pi-bots/commit/05453b9a7fbd0bb03006dac438c22c171553f805))
* **github:** receive native conversation attachments ([#128](https://github.com/boadij/pi-bots/issues/128)) ([b81817b](https://github.com/boadij/pi-bots/commit/b81817bc889738f9d0f39f21722ef1982942b554))
* **github:** support profile-scoped default bot handles ([#121](https://github.com/boadij/pi-bots/issues/121)) ([5540219](https://github.com/boadij/pi-bots/commit/554021920a2e3780166ccc85a63a9a103fb067b0))
* support bidirectional Telegram file and media attachments ([#119](https://github.com/boadij/pi-bots/issues/119)) ([a65e068](https://github.com/boadij/pi-bots/commit/a65e068381458c4fc8e915dd6bd65af5d7d16c8f))
* **telegram:** show native agent activity indicators ([#122](https://github.com/boadij/pi-bots/issues/122)) ([7b5b92f](https://github.com/boadij/pi-bots/commit/7b5b92fe587cc76bd9d76817ad3e843b2d32675a))
* **telegram:** support forwarded messages and external replies ([#127](https://github.com/boadij/pi-bots/issues/127)) ([628d808](https://github.com/boadij/pi-bots/commit/628d808530e0e466ae5c224b93978e73cf184216))
* **telegram:** support native interactive buttons ([#125](https://github.com/boadij/pi-bots/issues/125)) ([642e9c9](https://github.com/boadij/pi-bots/commit/642e9c9246f7e3cb5860ae3510f3394ff6222af6))
* unify conversation publication with bot_send ([#118](https://github.com/boadij/pi-bots/issues/118)) ([9aa61d1](https://github.com/boadij/pi-bots/commit/9aa61d111744cd6bf98ddfeba956efc2d853ffdb))


### Fixes

* **test:** await Telegram admission before General replies ([#107](https://github.com/boadij/pi-bots/issues/107)) ([29503cd](https://github.com/boadij/pi-bots/commit/29503cd5b8e64899308959e837ca4bc282636dc4))


### Refactoring

* modularize shared communication core and provider runtimes ([#117](https://github.com/boadij/pi-bots/issues/117)) ([21cd7f1](https://github.com/boadij/pi-bots/commit/21cd7f132238c460c1ff6ff836c601ef51c10a5f))
* **settings:** clarify observable communication controls ([#129](https://github.com/boadij/pi-bots/issues/129)) ([d8ccbef](https://github.com/boadij/pi-bots/commit/d8ccbef803d1b91d018527735a32a45be0a1aed5))
* **settings:** save GitHub changes on exit ([#123](https://github.com/boadij/pi-bots/issues/123)) ([72d4705](https://github.com/boadij/pi-bots/commit/72d47057cac8e83eb8b8047a655680f3791914c9))
* simplify attachment handling and upload authorization ([#120](https://github.com/boadij/pi-bots/issues/120)) ([d6e6084](https://github.com/boadij/pi-bots/commit/d6e60845792f55b6edfe0e1b3b0aee5b8e395b80))


### Documentation

* consolidate documentation into a minimal reference network ([#124](https://github.com/boadij/pi-bots/issues/124)) ([ca72068](https://github.com/boadij/pi-bots/commit/ca720689f9d038369d910ddd8dc7b6e421470aa2))


### Other Changes

* **package:** improve package discoverability ([#130](https://github.com/boadij/pi-bots/issues/130)) ([6039fdb](https://github.com/boadij/pi-bots/commit/6039fdb28694ca8bfa8b64699a4d33d9b13af1eb))
* **package:** retain playful bot branding ([#131](https://github.com/boadij/pi-bots/issues/131)) ([93a1291](https://github.com/boadij/pi-bots/commit/93a1291886b1437ab0410ee669917fce4babf95f))

## [0.10.0](https://github.com/boadij/pi-bots/compare/v0.9.0...v0.10.0) (2026-12-12)


### Features

* **settings:** simplify communication and recovery flows ([#100](https://github.com/boadij/pi-bots/issues/100)) ([93cd84e](https://github.com/boadij/pi-bots/commit/93cd84e3ba18dba9a1c7e0a28deda7fa0dc9e231))
* **telegram:** enable passive conversation-scoped peer context ([#101](https://github.com/boadij/pi-bots/issues/101)) ([7e0dcb3](https://github.com/boadij/pi-bots/commit/7e0dcb3803ffe3d70803b79e9a953bae3549e2f5))
* **telegram:** enroll groups through native membership events ([#96](https://github.com/boadij/pi-bots/issues/96)) ([5184e07](https://github.com/boadij/pi-bots/commit/5184e07d6d3481397db66c72cdd092e3310cbee3))
* **telegram:** expose conversation metadata snapshots ([#102](https://github.com/boadij/pi-bots/issues/102)) ([41a6d48](https://github.com/boadij/pi-bots/commit/41a6d480a49702936fd1d5a26d23675cafbd033c))
* **telegram:** receive trusted peer bots as conversation context ([#97](https://github.com/boadij/pi-bots/issues/97)) ([5124c26](https://github.com/boadij/pi-bots/commit/5124c26e44e978701c13b0fb112c9518f2455837))
* **telegram:** streamline managed bot onboarding ([#98](https://github.com/boadij/pi-bots/issues/98)) ([781300b](https://github.com/boadij/pi-bots/commit/781300b983a96c2d7a1b1bd305e4241e33fdd52e))
* **telegram:** support natural group conversation participation ([#93](https://github.com/boadij/pi-bots/issues/93)) ([bee3789](https://github.com/boadij/pi-bots/commit/bee378902a8c42ca539c7ed02fee0e077b0bb6aa))


### Fixes

* **telegram:** preserve chat authorization across group migration ([#95](https://github.com/boadij/pi-bots/issues/95)) ([475cc91](https://github.com/boadij/pi-bots/commit/475cc91072914898c0c0e175d28756d737cfede7))
* **telegram:** recover interrupted delivery feedback ([#103](https://github.com/boadij/pi-bots/issues/103)) ([9f39ed0](https://github.com/boadij/pi-bots/commit/9f39ed075a460b31edc0f755655f72b1746d9c33))
* **telegram:** shorten onboarding confirmations ([#99](https://github.com/boadij/pi-bots/issues/99)) ([28b07d6](https://github.com/boadij/pi-bots/commit/28b07d68e4a9608f1f6e043c47098ced163f1e5f))
* **test:** wait for mixed-provider footer refresh ([#106](https://github.com/boadij/pi-bots/issues/106)) ([4b10e35](https://github.com/boadij/pi-bots/commit/4b10e35559b84b33237bbc01bc80a250513e278a))


### Refactoring

* **telegram:** default to natural group participation ([#104](https://github.com/boadij/pi-bots/issues/104)) ([8f8590d](https://github.com/boadij/pi-bots/commit/8f8590da33917448cff165ed9234fc504ed9acb6))


### Documentation

* simplify README landing page ([#105](https://github.com/boadij/pi-bots/issues/105)) ([7dc6fd0](https://github.com/boadij/pi-bots/commit/7dc6fd066941d166f7eb45332d95611f2be8055e))

## [0.9.0](https://github.com/boadij/pi-bots/compare/v0.8.0...v0.9.0) (2026-12-11)


### ⚠ BREAKING CHANGES

* Stop all Pi Bots runtimes, archive the profile's existing `pi-bots/` storage directory outside that path, and configure bindings again. No older state, accepted inbox history, delivery receipts or reply intents are imported. Native Pi transcripts remain untouched. Reimport Telegram credentials and pair chats. Deduplication history from archived state is not available in the new state. Do not retry old uncertain publications without inspecting the external conversation first.

### Features

* fan in queued bot requests at native startup ([#83](https://github.com/boadij/pi-bots/issues/83)) ([94895b3](https://github.com/boadij/pi-bots/commit/94895b364dc86c10c473ee40d887126cc601fb42))
* simplify GitHub and Telegram bot removal ([#70](https://github.com/boadij/pi-bots/issues/70)) ([64d6745](https://github.com/boadij/pi-bots/commit/64d6745f2f0badb78670d649c9e505569f58ac39))
* support independent GitHub and Telegram bindings ([#79](https://github.com/boadij/pi-bots/issues/79)) ([acc0b42](https://github.com/boadij/pi-bots/commit/acc0b4203a9ab92f7b150844d70fa3b983f94d32))
* **telegram:** acknowledge confirmed reaction deliveries ([#87](https://github.com/boadij/pi-bots/issues/87)) ([fe6c0e7](https://github.com/boadij/pi-bots/commit/fe6c0e7d1de56dc6aab3659dc6faa6248138cace))
* **telegram:** preserve native reply context and receive reactions ([#86](https://github.com/boadij/pi-bots/issues/86)) ([80954e4](https://github.com/boadij/pi-bots/commit/80954e4eb7d8e3d7ea2289fb9cc0b52cdfc06445))


### Fixes

* allow fresh communication setup in an existing Pi session ([#80](https://github.com/boadij/pi-bots/issues/80)) ([31a2acb](https://github.com/boadij/pi-bots/commit/31a2acb33e42ce64c699e235a19d87b127bffc35))
* **context:** preserve model prefix across communication changes ([#66](https://github.com/boadij/pi-bots/issues/66)) ([d673715](https://github.com/boadij/pi-bots/commit/d673715ebb6c49d006b77d4e12a0b18c1ee42cf1))
* **deps:** coordinate Pi SDK updates ([#90](https://github.com/boadij/pi-bots/issues/90)) ([7edcd8b](https://github.com/boadij/pi-bots/commit/7edcd8b285809680061c2c448cbe06c707dddd3c))
* improve configuration notices and settings layout ([#81](https://github.com/boadij/pi-bots/issues/81)) ([4c4aa83](https://github.com/boadij/pi-bots/commit/4c4aa83105d71f683682aa692688fb007f7ac222))
* preserve Telegram write authority and unify operational status ([#78](https://github.com/boadij/pi-bots/issues/78)) ([be3b70e](https://github.com/boadij/pi-bots/commit/be3b70e9383fa5d9aad8c1af6e831081c0c48d91))
* **settings:** make bot setup cancellable and recoverable ([#69](https://github.com/boadij/pi-bots/issues/69)) ([8514f06](https://github.com/boadij/pi-bots/commit/8514f067ada583e36475d354ded2028b4e1799e8))


### Documentation

* strengthen agent-facing design and engineering principles ([#71](https://github.com/boadij/pi-bots/issues/71)) ([43fc3b6](https://github.com/boadij/pi-bots/commit/43fc3b63f0d069ed3abc66a6e55adbeeae7eef10))


### Tests

* verify durable bot delivery with the native Pi runtime ([#82](https://github.com/boadij/pi-bots/issues/82)) ([c59adfd](https://github.com/boadij/pi-bots/commit/c59adfd411e958c21e533de4487b32e38402ac84))


### Other Changes

* **deps:** update pi sdk to v1.10.0 ([#89](https://github.com/boadij/pi-bots/issues/89)) ([9af9019](https://github.com/boadij/pi-bots/commit/9af90198794e26a30f9742154deb5a7e0fae2b00))

## [0.8.0](https://github.com/boadij/pi-bots/compare/v0.7.0...v0.8.0) (2026-12-11)


### Features

* add native Telegram bot integration ([#55](https://github.com/boadij/pi-bots/issues/55)) ([69fbd30](https://github.com/boadij/pi-bots/commit/69fbd306e27570a7f29dcd2df31f48264a642cde))
* **settings:** streamline bot setup and safe reassignment ([#61](https://github.com/boadij/pi-bots/issues/61)) ([3a06615](https://github.com/boadij/pi-bots/commit/3a06615cef836b374257cba37df232154ad21e11))
* **telegram:** show conversation context and accurate listener health ([#63](https://github.com/boadij/pi-bots/issues/63)) ([9ea6159](https://github.com/boadij/pi-bots/commit/9ea6159229a6272a54127df53bf1c7ef5ed94b5d))
* **ui:** show compact themed communication scope in footer ([#64](https://github.com/boadij/pi-bots/issues/64)) ([f8e0213](https://github.com/boadij/pi-bots/commit/f8e02136ee0c9c19a1c27a90df415cfc59d73afa))
* unify provider settings and simplify bot setup ([#59](https://github.com/boadij/pi-bots/issues/59)) ([2817e7f](https://github.com/boadij/pi-bots/commit/2817e7f1f2db4322a5a77903cde3707c4b8c6e7e))


### Fixes

* **delivery:** acknowledge confirmed delivery promptly ([#60](https://github.com/boadij/pi-bots/issues/60)) ([32c92ce](https://github.com/boadij/pi-bots/commit/32c92ce7849daf4254bd15d24abcdb6eca7806f8))
* make Pi Bots portable across Linux, macOS and Windows ([#57](https://github.com/boadij/pi-bots/issues/57)) ([32abc52](https://github.com/boadij/pi-bots/commit/32abc525155ef4481e001f12ba1cd02cdcdff9c4))
* **test:** verify durable dispatch transitions deterministically ([#52](https://github.com/boadij/pi-bots/issues/52)) ([587d02a](https://github.com/boadij/pi-bots/commit/587d02ac75955e2b7841aad233ebf6a2ab18cbcb))


### Documentation

* establish release notes style guide ([#51](https://github.com/boadij/pi-bots/issues/51)) ([8d7ab4d](https://github.com/boadij/pi-bots/commit/8d7ab4df524b890a4156299c604fd13d71c23265))


### CI

* align release changelog policy with Pi Herdsman ([#65](https://github.com/boadij/pi-bots/issues/65)) ([b25e7a1](https://github.com/boadij/pi-bots/commit/b25e7a14bdacee15cb5be8a0f27240aeeee22aee))


### Other Changes

* **deps:** update dependency @types/node to v24.19.5 ([#56](https://github.com/boadij/pi-bots/issues/56)) ([81d70df](https://github.com/boadij/pi-bots/commit/81d70dfb95dcd7a9d2b9ac1600ee5d256a8135d0))
* **deps:** update pi sdk to v1.9.0 ([#54](https://github.com/boadij/pi-bots/issues/54)) ([a814694](https://github.com/boadij/pi-bots/commit/a814694712b5159e84bc50654f3b937029a679eb))
* **deps:** update pi sdk to v1.9.1 ([#62](https://github.com/boadij/pi-bots/issues/62)) ([8b13239](https://github.com/boadij/pi-bots/commit/8b13239280b7b27cf74aad2385c93eed368e9bc6))

## [0.7.0](https://github.com/boadij/pi-bots/compare/v0.6.1...v0.7.0) (2026-12-09)


### Features

* provide native model guidance and runtime context ([#47](https://github.com/boadij/pi-bots/issues/47)) ([87c2dcd](https://github.com/boadij/pi-bots/commit/87c2dcd13c09b0ed29a77044b198c0483e6e63a2))
* support unambiguous qualified bot handles ([#50](https://github.com/boadij/pi-bots/issues/50)) ([44329a4](https://github.com/boadij/pi-bots/commit/44329a4574508a7117d3c507500f8f9deeb5effb))

## [0.6.1](https://github.com/boadij/pi-bots/compare/v0.6.0...v0.6.1) (2026-12-03)


### Bug Fixes

* decouple write authority from routine polling verification ([#35](https://github.com/boadij/pi-bots/issues/35)) ([e2304d9](https://github.com/boadij/pi-bots/commit/e2304d95fef64a4547024042747ba803f7f19a7c))

## [0.6.0](https://github.com/boadij/pi-bots/compare/v0.5.0...v0.6.0) (2026-12-03)


### Features

* deliver expandable GitHub messages ([#34](https://github.com/boadij/pi-bots/issues/34)) ([fecc505](https://github.com/boadij/pi-bots/commit/fecc5056ba3001159dbc6b656045c621b5d26bc4))


### Bug Fixes

* distinguish unresolved reaction targets from listener degradation ([#31](https://github.com/boadij/pi-bots/issues/31)) ([d3f6ac4](https://github.com/boadij/pi-bots/commit/d3f6ac4f6eb2e6e619b3d9cb17071f0345e5148b))

## [0.5.0](https://github.com/boadij/pi-bots/compare/v0.4.0...v0.5.0) (2026-12-02)


### ⚠ BREAKING CHANGES

* simplify bot activation and expose native commands ([#25](https://github.com/boadij/pi-bots/issues/25))

### Features

* simplify bot activation and expose native commands ([#25](https://github.com/boadij/pi-bots/issues/25)) ([d6c1332](https://github.com/boadij/pi-bots/commit/d6c13326f1f25e95240ca363c4453f2d6158a04e))


### Bug Fixes

* improve reaction polling scheduling and batching ([#28](https://github.com/boadij/pi-bots/issues/28)) ([096457f](https://github.com/boadij/pi-bots/commit/096457fe5d354867a3895f0a8ef9a211afef37bb))

## [0.4.0](https://github.com/boadij/pi-bots/compare/v0.3.0...v0.4.0) (2026-12-01)


### Features

* add native bot settings and GitHub account selection ([#22](https://github.com/boadij/pi-bots/issues/22)) ([9e6c61f](https://github.com/boadij/pi-bots/commit/9e6c61f507befa5e548cf384570c034837204e49)), closes [#21](https://github.com/boadij/pi-bots/issues/21)
* support bidirectional bot communication ([#18](https://github.com/boadij/pi-bots/issues/18)) ([8dd46b1](https://github.com/boadij/pi-bots/commit/8dd46b1b20abd504a0280e42209dd1bb24a1d559)), closes [#14](https://github.com/boadij/pi-bots/issues/14)


### Bug Fixes

* declare host-provided dependencies as peers ([#20](https://github.com/boadij/pi-bots/issues/20)) ([617eab4](https://github.com/boadij/pi-bots/commit/617eab465d6792329b55112ece09d2f10fb6f586))

## [0.3.0](https://github.com/boadij/pi-bots/compare/v0.2.0...v0.3.0) (2026-12-01)


### Features

* expose short semantic artifact paths ([#12](https://github.com/boadij/pi-bots/issues/12)) ([6612aed](https://github.com/boadij/pi-bots/commit/6612aed5a04ba92cfea1ff36138fb69478c638a1))
* support title, edit and label addressing ([#11](https://github.com/boadij/pi-bots/issues/11)) ([165abd5](https://github.com/boadij/pi-bots/commit/165abd5cbd56ec5a9e8c8dc79d237d01369aefee))


### Bug Fixes

* activate listeners without redundant source preflight ([#6](https://github.com/boadij/pi-bots/issues/6)) ([ad666a1](https://github.com/boadij/pi-bots/commit/ad666a1d654394ea27e12943a9926ba35e046f29))

## [0.2.0](https://github.com/boadij/pi-bots/compare/v0.1.0...v0.2.0) (2026-12-01)


### ⚠ BREAKING CHANGES

* rename project to Pi Bots ([#4](https://github.com/boadij/pi-bots/issues/4))

### Code Refactoring

* rename project to Pi Bots ([#4](https://github.com/boadij/pi-bots/issues/4)) ([42aedfb](https://github.com/boadij/pi-bots/commit/42aedfb81ebaa66f5d1521e23bf1e1f5e5ea8743))

## 0.1.0 (2026-11-30)


### Features

* introduce Pi Bots for addressable Pi sessions ([#1](https://github.com/boadij/pi-bots/issues/1)) ([b65a158](https://github.com/boadij/pi-bots/commit/b65a15881148ddd59c53d7c28c4f7da275910b28))


### Bug Fixes

* start releases at 0.1.0 ([#3](https://github.com/boadij/pi-bots/issues/3)) ([2719e2d](https://github.com/boadij/pi-bots/commit/2719e2dfe984198ce0cdefef6b26c1b5152328da))
