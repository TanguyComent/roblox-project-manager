# Plugin Rojo pour les places de test

`RojoRPM-<version>.rbxm` est le plugin Rojo officiel ([rojo-rbx/rojo](https://github.com/rojo-rbx/rojo)), avec un petit module en plus : `RpmBridge.luau`.

## Ce que le module ajoute

Il ajoute un point d'entrée scriptable : une `BindableFunction` `CoreGui.RpmRojoBridge`, dans le DataModel d'édition.

- Elle répond à `connect(port)`, `disconnect` et `status`.
- Elle ne fait rien tant que personne ne l'appelle : pas de boucle, pas de requête.
- Utilisé à la main, le plugin se comporte exactement comme Rojo.

Quand un agent réserve une place de test, le Worker l'appelle via `execute_luau` du MCP de Studio. Il connecte ainsi Studio au `rojo serve` de la branche, sur le port choisi.

## Installation

Le Worker copie ce fichier dans `%LOCALAPPDATA%\Roblox\Plugins\RojoManagedPlugin.rbxm` avant d'ouvrir Studio. C'est le même nom que le plugin installé par `rojo plugin install`, ce qui évite d'avoir deux Rojo à la fois.

- L'original est gardé une fois, sous le nom `RojoManagedPlugin.rbxm.rpm-backup`.
- Après un `rojo plugin install`, le Worker remet sa version à la prochaine réservation.

## Régénérer le plugin

À faire pour une nouvelle version de Rojo, ou quand `RpmBridge.luau` change. Il faut Lune.

```
./bin/build-rojo-plugin.sh 7.7.1
```

## Licences

- Le plugin Rojo est sous [Mozilla Public License 2.0](https://www.mozilla.org/MPL/2.0/), comme Rojo.
- Ses sources sont sur [rojo-rbx/rojo](https://github.com/rojo-rbx/rojo/tree/master/plugin).
- Nos modifications, `RpmBridge.luau` et `patch-rojo-plugin.luau`, sont dans ce dossier, sous la même licence.
