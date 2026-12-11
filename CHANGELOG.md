# Changelog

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
