--!strict
-- RpmBridge : un point d'entree SCRIPTABLE pour le plugin Rojo officiel (roblox-project-manager).
--
-- Ajoute au plugin Rojo par patch-rojo-plugin.luau : deux lignes dans Plugin.App (debut de App:init et de App:willUnmount) appellent attach / detach. Le plugin se comporte exactement comme Rojo
-- quand on l'utilise a la main ; ce module n'ajoute ni boucle ni requete reseau. Il pose seulement, dans le DataModel d'edition, une BindableFunction
-- dans CoreGui (jamais sauvegarde dans la place) que n'importe quel script de Studio peut appeler, par exemple le Worker via execute_luau du MCP :
--
--   local rojo = game:GetService("CoreGui"):WaitForChild("RpmRojoBridge", 10)
--   rojo:Invoke("connect", 34872)   -- se connecte a localhost:34872, accepte le premier sync, attend Connected (ou Error)
--   rojo:Invoke("status")           -- { status, host, port, projectName, error }
--   rojo:Invoke("disconnect")
--
-- Version : voir VERSION (le Worker la lit pour savoir si le plugin installe est a jour).

local CoreGui = game:GetService("CoreGui")
local RunService = game:GetService("RunService")

local NAME = "RpmRojoBridge"
local VERSION = 1
local CONNECT_TIMEOUT = 60 -- secondes : le premier sync d'un gros projet peut etre long

local Bridge = {}

local attachedApp: any = nil
local entry: BindableFunction? = nil

local function status(app: any)
	local state = app.state or {}
	return {
		bridge = VERSION,
		status = state.appStatus,
		host = app.host:getValue(),
		port = app.port:getValue(),
		projectName = state.projectName,
		-- Rojo garde le dernier message d'erreur apres une reconnexion : on ne le donne que si la page affichee est l'erreur
		error = if state.appStatus == "Error" then state.errorMessage else nil,
	}
end

local function inSession(app: any): boolean
	local session = app.serveSession
	return session ~= nil and session:getStatus() ~= "Disconnected"
end

-- Attend que Rojo soit connecte ou en erreur ; accepte la confirmation du premier sync si `accept`.
local function settle(app: any, accept: boolean, timeout: number)
	local deadline = os.clock() + timeout
	while os.clock() < deadline do
		local current = (app.state or {}).appStatus
		if current == "Confirming" then
			if not accept then
				break
			end
			app.confirmationBindable:Fire("Accept")
		elseif current == "Connected" or current == "Error" then
			break
		end
		task.wait(0.1)
	end
	return status(app)
end

local commands = {}

function commands.status(app: any)
	return status(app)
end

-- Se connecte au serveur Rojo de cette machine sur `port`. Une session deja ouverte sur ce port est gardee ; une autre est fermee d'abord.
-- options.accept (defaut true) : accepter la confirmation du premier sync ; options.timeout : attente maximale en secondes.
function commands.connect(app: any, port: any, options: any)
	local n = tonumber(port)
	if n == nil or n ~= math.floor(n) or n < 1 or n > 65535 then
		error("connect : port invalide", 0)
	end
	local opts = if type(options) == "table" then options else {}
	local accept = opts.accept ~= false
	local timeout = if type(opts.timeout) == "number" then math.clamp(opts.timeout, 1, 600) else CONNECT_TIMEOUT
	if inSession(app) and tonumber(app.port:getValue()) == n and app.host:getValue() == "localhost" then
		return settle(app, accept, timeout)
	end
	if inSession(app) then
		app:endSession()
	end
	-- un ancien message d'erreur se lirait comme le resultat de cette tentative
	if (app.state or {}).appStatus == "Error" then
		app:setState({ appStatus = "NotConnected" })
	end
	app.setHost("localhost")
	app.setPort(tostring(n))
	task.spawn(app.startSession, app) -- startSession peut attendre (verrou de sync) : dans son propre fil
	return settle(app, accept, timeout)
end

function commands.disconnect(app: any)
	if inSession(app) then
		app:endSession()
	end
	return status(app)
end

function Bridge.attach(app: any)
	-- seulement dans le DataModel d'edition (pas dans les tests en jeu, qui ont leur propre copie du plugin)
	if not RunService:IsEdit() or entry ~= nil then
		return
	end
	local fn = Instance.new("BindableFunction")
	fn.Name = NAME
	fn.Archivable = false
	fn.OnInvoke = function(command: any, ...: any)
		local handler = if type(command) == "string" then (commands :: any)[command] else nil
		if handler == nil then
			error(`RpmRojoBridge : commande inconnue ({tostring(command)}) ; attendu connect, disconnect ou status`, 0)
		end
		return handler(app, ...)
	end
	fn.Parent = CoreGui
	attachedApp = app
	entry = fn
end

function Bridge.detach(app: any)
	if attachedApp == app and entry then
		entry:Destroy()
		entry = nil
		attachedApp = nil
	end
end

return Bridge
