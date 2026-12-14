# PineLauncher

A simple launcher for games.

![PineLauncher](preview.png)

[Download for Windows](../../releases/latest) · Windows 10 and 11 (x64)

Games run in Windows AppContainer. Some games and installers require permissions that AppContainer blocks.

Games can save files in their isolated profile. Supported Windows Unity games also save PlayerPrefs there automatically through a temporary registry key. PineLauncher leaves existing Windows settings keys alone. Eligible keys from earlier versions can be backed up and moved into game storage from the game page.

If Stop has to end an unresponsive game, PineLauncher captures the files after its processes exit and keeps the previous save as a recovery copy. Games that use an absolute host path or a Windows Documents folder redirected outside the private profile can still have trouble saving.

Build from source with Node.js 22+ on Windows: `npm ci`, `npm run build:native`, `npm start`.
