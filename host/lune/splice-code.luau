--!strict
-- Assemblage d'une place : la 3D (exportee par RoGit) et le code (construit par Rojo). Lance par le Host (src/place-build.ts) :
--   lune run splice-code.luau <place.rbxl> <code.rbxl> <chemins.json> <sortie.rbxl>
-- <chemins.json> : liste des chemins (depuis la racine, separes par « / ») des instances que Rojo cree a partir des fichiers du depot (noeuds avec
-- $path du fichier projet). Pour chacun, l'instance de la place est remplacee par celle du build Rojo (ou supprimee si le build n'en a pas) :
-- le code supprime du depot disparait aussi. Tout le reste de la place (3D, scripts poses dans des modeles, services) est garde tel quel.
-- Sortie (derniere ligne) : un JSON { replaced, removed, created }.
local fs = require("@lune/fs")
local process = require("@lune/process")
local roblox = require("@lune/roblox")
local serde = require("@lune/serde")

local args = process.args
if #args ~= 4 then
	error("usage : lune run splice-code.luau <place.rbxl> <code.rbxl> <chemins.json> <sortie.rbxl>")
end

local place = roblox.deserializePlace(fs.readFile(args[1]))
local code = roblox.deserializePlace(fs.readFile(args[2]))
local paths = serde.decode("json", fs.readFile(args[3])) :: { string }

local function split(path: string): { string }
	local out = {}
	for part in string.gmatch(path, "[^/]+") do
		table.insert(out, part)
	end
	return out
end

local replaced, removed, created = 0, 0, 0

for _, path in paths do
	local parts = split(path)
	if #parts == 0 then
		continue
	end
	-- parents : ceux du build Rojo, recrees dans la place s'ils manquent (meme classe)
	local target: any = place
	local source: any = code
	for i = 1, #parts - 1 do
		source = if source then source:FindFirstChild(parts[i]) else nil
		local nextTarget = target:FindFirstChild(parts[i])
		if not nextTarget then
			if not source then
				target = nil
				break
			end
			nextTarget = roblox.Instance.new(source.ClassName)
			nextTarget.Name = parts[i]
			nextTarget.Parent = target
			created += 1
		end
		target = nextTarget
	end
	if not target then
		continue -- ni la place ni le build n'ont ce parent : rien a faire
	end
	local name = parts[#parts]
	for _, child in target:GetChildren() do
		if child.Name == name then
			child:Destroy()
			removed += 1
		end
	end
	local built = if source then source:FindFirstChild(name) else nil
	if built then
		built:Clone().Parent = target
		replaced += 1
	end
end

fs.writeFile(args[4], roblox.serializePlace(place))
print(serde.encode("json", { replaced = replaced, removed = removed, created = created }))
