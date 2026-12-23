# Changelog

All notable changes to this integration are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions
follow [Semantic Versioning](https://semver.org/). This file is generated at
each release from the Conventional Commits: do not edit it by hand.

## [1.12.0] - 2026-12-23

### Added

- add a scene trigger for a press on a doorbell ([#25](https://github.com/William-De71/gladys-reolink/pull/25), [86aed7b](https://github.com/William-De71/gladys-reolink/commit/86aed7bdef313607c5e5d57fb77da4a0b7724a0e))

## [1.11.1] - 2026-12-23

### Fixed

- keep the same device when a camera changes its serial number at a reboot ([#24](https://github.com/William-De71/gladys-reolink/pull/24), [ab95e26](https://github.com/William-De71/gladys-reolink/commit/ab95e261aac37e61212aae2ce57316230b6a0cff))

## [1.11.0] - 2026-12-22

### Added

- add the Reolink camera, cameras and detections dashboard widgets ([#22](https://github.com/William-De71/gladys-reolink/pull/22), [d163bec](https://github.com/William-De71/gladys-reolink/commit/d163becc65951ae49c97dfd2f0e3e4fb281dfbbd))

## [1.10.0] - 2026-12-19

### Added

- add scene triggers for detections and offline cameras ([#21](https://github.com/William-De71/gladys-reolink/pull/21), [10cc26d](https://github.com/William-De71/gladys-reolink/commit/10cc26d9bf54a61c7130dabebff8574d66ed2dd0))

## [1.9.0] - 2026-12-16

### Added

- add a "take a fresh image" scene action ([#20](https://github.com/William-De71/gladys-reolink/pull/20), [3b508e4](https://github.com/William-De71/gladys-reolink/commit/3b508e4547990d5ce9959117b6cae72c279bee59))

## [1.8.0] - 2026-12-13

### Added

- suggest the network search when no camera is found ([#15](https://github.com/William-De71/gladys-reolink/pull/15), [0d653af](https://github.com/William-De71/gladys-reolink/commit/0d653af2dee76f9d6b34192d328c1bed4b1d4ae4))

## [1.7.0] - 2026-12-13

### Added

- name the cameras found before the password is filled in, and those that refuse it ([#13](https://github.com/William-De71/gladys-reolink/pull/13), [aec94e0](https://github.com/William-De71/gladys-reolink/commit/aec94e060e107e7bad30e37be54b366ede844f4c))

### Fixed

- shorten the description of the "Search the whole local network" option ([#11](https://github.com/William-De71/gladys-reolink/pull/11), [4e931d1](https://github.com/William-De71/gladys-reolink/commit/4e931d11638b4af3424011f7ebf4adfb70615a4d))
- run one camera discovery at a time ([#12](https://github.com/William-De71/gladys-reolink/pull/12), [00689ce](https://github.com/William-De71/gladys-reolink/commit/00689ce52f6e784bd8326796c7626ed613960147))

## [1.6.0] - 2026-12-11

### Added

- **discovery:** add an option to search the whole local network for the cameras ([#10](https://github.com/William-De71/gladys-reolink/pull/10), [d748afc](https://github.com/William-De71/gladys-reolink/commit/d748afcd66ea1a0a8bbb06986f5a080457ae0df7))

## [1.5.1] - 2026-12-11

### Fixed

- make the manifest inside the image readable by Gladys ([#9](https://github.com/William-De71/gladys-reolink/pull/9), [2a1ace2](https://github.com/William-De71/gladys-reolink/commit/2a1ace296587869e9102dc443776ae0ab9a3c9a7))
- tell battery camera owners they need a Home Hub when a camera does not answer ([#8](https://github.com/William-De71/gladys-reolink/pull/8), [d5b850f](https://github.com/William-De71/gladys-reolink/commit/d5b850f02665840cec59133aa7a11209a7ca1cf7))
- show the failure messages of the action buttons in red ([#7](https://github.com/William-De71/gladys-reolink/pull/7), [c5d6bdf](https://github.com/William-De71/gladys-reolink/commit/c5d6bdf1d67b03c121c367b854b4482397a3fcb8))

## [1.5.0] - 2026-10-25

### Added

- require Gladys 5.3 and declare catalog keywords ([0a912ff](https://github.com/William-De71/gladys-reolink/commit/0a912fff9b60f63d142e029f303c53c2c91a6bb2))

## [1.4.2] - 2026-10-24

### Security

- build the image on Node.js 24.22.1 or later ([72a8224](https://github.com/William-De71/gladys-reolink/commit/72a8224bf07e2e3fdeb6870e4b58e9e2fcb57b2a))

## [1.4.1] - 2026-10-15

### Fixed

- **discovery:** explain why a camera is not found when its HTTP API is off ([299082d](https://github.com/William-De71/gladys-reolink/commit/299082d995dbffe724cb15dc53911411fbfb694c))

## [1.4.0] - 2026-10-13

### Added

- **devices:** show whether a battery or solar camera is charging ([29a3b6b](https://github.com/William-De71/gladys-reolink/commit/29a3b6be08885fbf573bf245a5e2d5eb64c8c75d))

### Fixed

- show the state of a camera as soon as it is added, and of its lights as soon as they are switched ([18d6607](https://github.com/William-De71/gladys-reolink/commit/18d6607cfa9b0a9021d69d2597aac43478292a07))

## [1.3.0](https://github.com/William-De71/gladys-reolink/compare/v1.2.0...v1.3.0) (2026-10-11)

### Features

* **reolink:** instant ONVIF detections, native PTZ controls and doorbell ring ([5049ead](https://github.com/William-De71/gladys-reolink/commit/5049ead6b23f1a2aeb5da64786429a8c5332611b))

## [1.2.0](https://github.com/William-De71/gladys-reolink/compare/v1.1.0...v1.2.0) (2026-08-26)

### Features

* **reolink:** stop waking sleeping battery cameras on a timer ([335604a](https://github.com/William-De71/gladys-reolink/commit/335604ab15a52a3259b8ec3a1e4c0efc51500c70))
* **reolink:** support the Home Hub and NVR, one device per camera ([81b00ae](https://github.com/William-De71/gladys-reolink/commit/81b00ae749dd2ecfc948cc82f1c4957de05f8870))

### Bug Fixes

* **reolink:** name the cameras a hub does not describe, doorbell included ([05ac029](https://github.com/William-De71/gladys-reolink/commit/05ac0297bef28298e3e4a03f039b9f525f53d04b))

## [1.1.0](https://github.com/William-De71/gladys-reolink/compare/v1.0.1...v1.1.0) (2026-08-20)

### Features

* support SDK 0.12.0, store categories and automatic changelog ([2106519](https://github.com/William-De71/gladys-reolink/commit/210651936977283fffdb7033c2159baa0210c600))

### Miscellaneous

* restore the manifest formatting broken by release 1.0.1 ([184e7f1](https://github.com/William-De71/gladys-reolink/commit/184e7f16e4c36fbc93b0b0a1bf359519777862d8))

## [1.0.0](https://github.com/William-De71/gladys-reolink/compare/a7f22308f9e6f027d46ccbff8c5c6206acd55942...v1.0.0) (2026-08-02)

### Features

* add Reolink external integration for Gladys Assistant ([a7f2230](https://github.com/William-De71/gladys-reolink/commit/a7f22308f9e6f027d46ccbff8c5c6206acd55942))

### Bug Fixes

* hold back the AI detections until Gladys can display them ([68a1d69](https://github.com/William-De71/gladys-reolink/commit/68a1d693911450472b55496c38585fd8019ed89e))

[1.12.0]: https://github.com/William-De71/gladys-reolink/compare/v1.11.1...v1.12.0
[1.11.1]: https://github.com/William-De71/gladys-reolink/compare/v1.11.0...v1.11.1
[1.11.0]: https://github.com/William-De71/gladys-reolink/compare/v1.10.0...v1.11.0
[1.10.0]: https://github.com/William-De71/gladys-reolink/compare/v1.9.0...v1.10.0
[1.9.0]: https://github.com/William-De71/gladys-reolink/compare/v1.8.0...v1.9.0
[1.8.0]: https://github.com/William-De71/gladys-reolink/compare/v1.7.0...v1.8.0
[1.7.0]: https://github.com/William-De71/gladys-reolink/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/William-De71/gladys-reolink/compare/v1.5.1...v1.6.0
[1.5.1]: https://github.com/William-De71/gladys-reolink/compare/v1.5.0...v1.5.1
[1.5.0]: https://github.com/William-De71/gladys-reolink/compare/v1.4.2...v1.5.0
[1.4.2]: https://github.com/William-De71/gladys-reolink/compare/v1.4.1...v1.4.2
[1.4.1]: https://github.com/William-De71/gladys-reolink/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/William-De71/gladys-reolink/compare/v1.3.0...v1.4.0
