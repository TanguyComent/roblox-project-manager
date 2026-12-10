-- Ajoute RpmBridge au plugin Rojo officiel (le .rbxm produit par « rojo plugin install » ou publie dans les releases de Rojo).
-- Usage : lune run patch-rojo-plugin.luau <Rojo.rbxm> <RpmBridge.luau> <sortie.rbxm>
-- N'ecrit rien si le plugin n'a pas la forme attendue (Plugin.App avec ses deux points d'accroche, une seule fois chacun).

local fs = require("@lune/fs")
local process = require("@lune/process")
local roblox = require("@lune/roblox")

local input, bridgePath, output = process.args[1], process.args[2], process.args[3]
if not (input and bridgePath and output) then
	error("Usage : lune run patch-rojo-plugin.luau <Rojo.rbxm> <RpmBridge.luau> <sortie.rbxm>", 0)
end

local roots = roblox.deserializeModel(fs.readFile(input))
local root = roots[1]
local plugin = root and root:FindFirstChild("Plugin")
local app = plugin and plugin:FindFirstChild("App")
if not (app and app:IsA("ModuleScript")) then
	error("Plugin Rojo non reconnu : Plugin.App introuvable", 0)
end
if plugin:FindFirstChild("RpmBridge") then
	error("Ce plugin contient deja RpmBridge", 0)
end

-- Insere `line` juste apres `anchor`, qui doit apparaitre exactement une fois.
local function after(source: string, anchor: string, line: string): string
	local first, last = string.find(source, anchor, 1, true)
	if not first or string.find(source, anchor, last + 1, true) then
		error(`Version de Rojo non prise en charge : « {anchor} » doit apparaitre exactement une fois dans Plugin.App`, 0)
	end
	return string.sub(source, 1, last) .. "\n" .. line .. string.sub(source, last + 1)
end

local source = app.Source
source = after(source, "function App:init()", "\trequire(script.Parent.RpmBridge).attach(self)")
source = after(source, "function App:willUnmount()", "\trequire(script.Parent.RpmBridge).detach(self)")
app.Source = source

local bridge = roblox.Instance.new("ModuleScript")
bridge.Name = "RpmBridge"
bridge.Source = fs.readFile(bridgePath)
bridge.Parent = plugin

fs.writeFile(output, roblox.serializeModel(roots))
print(`RpmBridge ajoute : {output}`)
