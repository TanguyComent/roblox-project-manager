// Le vrai script d'assemblage (lune/splice-code.luau), si Lune est installe sur cette machine (sinon le test est saute).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { luneSplice } from '../src/place-build.ts'

const hasLune = (() => { try { execFileSync('lune', ['--version'], { windowsHide: true }); return true } catch { return false } })()

// Fabrique les places de test, puis decrit le resultat : « chemin=classe » de chaque instance hors services vides
const MAKE = `
local fs = require("@lune/fs"); local roblox = require("@lune/roblox"); local process = require("@lune/process")
local function new(class, name, parent, props) local i = roblox.Instance.new(class); i.Name = name; for k, v in props or {} do i[k] = v end; i.Parent = parent; return i end
local dir = process.args[1]
local place = roblox.Instance.new("DataModel")
local rs = new("ReplicatedStorage", "ReplicatedStorage", place)
local shared = new("Folder", "Shared", rs); new("ModuleScript", "Old", shared, { Source = "return 'ancien'" })
new("Folder", "Shared", rs) -- doublon : supprime aussi
new("Folder", "Assets", rs) -- hors Rojo : garde
local ws = new("Workspace", "Workspace", place)
local door = new("Part", "Door", ws); new("Script", "DoorScript", door, { Source = "-- porte" })
fs.writeFile(dir .. "/place.rbxl", roblox.serializePlace(place))
local code = roblox.Instance.new("DataModel")
local crs = new("ReplicatedStorage", "ReplicatedStorage", code)
local cshared = new("Folder", "Shared", crs); new("ModuleScript", "New", cshared, { Source = "return 'nouveau'" })
local sp = new("StarterPlayer", "StarterPlayer", code)
local sps = new("StarterPlayerScripts", "StarterPlayerScripts", sp); local client = new("Folder", "Client", sps); new("LocalScript", "Main", client)
fs.writeFile(dir .. "/code.rbxl", roblox.serializePlace(code))
`
const DESCRIBE = `
local fs = require("@lune/fs"); local roblox = require("@lune/roblox"); local process = require("@lune/process")
local g = roblox.deserializePlace(fs.readFile(process.args[1]))
local out = {}
for _, d in g:GetDescendants() do table.insert(out, d:GetFullName() .. "=" .. d.ClassName) end
table.sort(out); print(table.concat(out, "\\n"))
`

test('Lune : les dossiers Rojo sont remplaces (doublons compris), les parents manquants crees, le reste garde', { skip: !hasLune && 'Lune absent' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rpm-lune-'))
  try {
    writeFileSync(join(dir, 'make.luau'), MAKE)
    writeFileSync(join(dir, 'describe.luau'), DESCRIBE)
    execFileSync('lune', ['run', join(dir, 'make.luau'), dir], { windowsHide: true })
    const r = await luneSplice('lune')(join(dir, 'place.rbxl'), join(dir, 'code.rbxl'), ['ReplicatedStorage/Shared', 'StarterPlayer/StarterPlayerScripts/Client', 'ServerScriptService/Gone'], join(dir, 'out.rbxl'))
    assert.deepEqual(r, { replaced: 2, removed: 2, created: 2 })
    const out = execFileSync('lune', ['run', join(dir, 'describe.luau'), join(dir, 'out.rbxl')], { windowsHide: true, encoding: 'utf8' }).trim().split(/\r?\n/)
    assert.deepEqual(out, [
      'ReplicatedStorage=ReplicatedStorage',
      'StarterPlayer=StarterPlayer', // absent de la place : cree, comme StarterPlayerScripts
      'Workspace=Workspace',
      'ReplicatedStorage.Assets=Folder',
      'ReplicatedStorage.Shared=Folder',
      'ReplicatedStorage.Shared.New=ModuleScript',
      'StarterPlayer.StarterPlayerScripts=StarterPlayerScripts',
      'StarterPlayer.StarterPlayerScripts.Client=Folder',
      'StarterPlayer.StarterPlayerScripts.Client.Main=LocalScript',
      'Workspace.Door=Part',
      'Workspace.Door.DoorScript=Script',
    ].sort())
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('Lune introuvable : erreur claire', async () => {
  await assert.rejects(luneSplice('lune-qui-n-existe-pas')('a', 'b', [], join(tmpdir(), 'x.rbxl')), /Lune est introuvable sur le Host/)
})
