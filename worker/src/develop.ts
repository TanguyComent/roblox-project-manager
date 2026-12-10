// Changements 3D de DEVELOP (voir host/src/develop-patches.ts) : le script de l'IA est execute dans une enveloppe Luau qui verifie qu'il est
// PUREMENT 3D. Avant et apres, elle releve :
//   - chaque script du jeu (Script, LocalScript, ModuleScript) : source, chemin, Enabled. Un script ajoute, supprime ou modifie = refus ;
//   - le nombre de descendants de chaque service hors 3D (tout sauf WORLD_SERVICES) : une difference = refus (interfaces, joueurs, equipes...).
// Le script tourne dans une fonction protegee (pcall) : une erreur est rapportee, rien n'est sauvegarde. L'enveloppe renvoie un JSON (voir parseCheck).
// La meme enveloppe sert a la repetition sur la place de test (proposition) et a l'application sur DEVELOP : ce qui a ete valide est ce qui tourne.

/** Services ou un changement 3D peut vivre (decors, terrain, eclairage, materiaux, modeles ranges, sons d'ambiance). */
export const WORLD_SERVICES = ['Workspace', 'Lighting', 'MaterialService', 'ReplicatedStorage', 'ServerStorage', 'SoundService'] as const

export interface CheckResult { ok: boolean; error: string | null; violations: string[]; changed: number; ms: number }

/** Le code Luau a executer : `script` (celui de l'IA) est insere tel quel dans le corps d'une fonction. */
export function developCheckCode(script: string): string {
  return `local HttpService = game:GetService("HttpService")
local WORLD = {${WORLD_SERVICES.map((n) => `${n} = true`).join(', ')}}
local function snapshot()
  local sources, names, counts, total = {}, {}, {}, 0
  for _, service in ipairs(game:GetChildren()) do
    pcall(function()
      local n = 0
      for _, d in ipairs(service:GetDescendants()) do
        n += 1
        if d:IsA("LuaSourceContainer") then
          local okSrc, src = pcall(function() return d.Source end)
          local enabled = d:IsA("BaseScript") and (d.Enabled and "1" or "0") or ""
          names[d] = d:GetFullName()
          sources[d] = (okSrc and src or "?") .. "\\0" .. names[d] .. "\\0" .. enabled
        end
      end
      counts[service] = n
      total += n
    end)
  end
  return sources, names, counts, total
end
local beforeSources, beforeNames, beforeCounts, beforeTotal = snapshot()
local started = os.clock()
local okRun, runError = pcall(function()
-- ===== script de l'IA =====
${script}
-- ===== fin du script =====
end)
local elapsed = math.floor((os.clock() - started) * 1000)
local afterSources, _, afterCounts, afterTotal = snapshot()
local violations = {}
local function add(text) if #violations < 20 then table.insert(violations, text) end end
for d, v in pairs(beforeSources) do
  local now = afterSources[d]
  if now == nil then add("script supprime : " .. beforeNames[d])
  elseif now ~= v then add("script modifie : " .. beforeNames[d]) end
end
for d in pairs(afterSources) do
  if beforeSources[d] == nil then add("script ajoute : " .. d:GetFullName()) end
end
for service, n in pairs(beforeCounts) do
  local okName, name = pcall(function() return service.ClassName end)
  if okName and not WORLD[name] and afterCounts[service] ~= nil and afterCounts[service] ~= n then
    add("service hors 3D modifie : " .. name .. " (" .. n .. " -> " .. afterCounts[service] .. " objets)")
  end
end
return HttpService:JSONEncode({ ok = okRun and #violations == 0, error = (not okRun) and tostring(runError) or nil, violations = violations, changed = afterTotal - beforeTotal, ms = elapsed })`
}

/** Lit le JSON de l'enveloppe ; une reponse illisible est un echec. */
export function parseCheck(text: string): CheckResult {
  let j: Record<string, unknown>
  try { j = JSON.parse(text.trim()) as Record<string, unknown> } catch { return { ok: false, error: `reponse inattendue de Studio : ${text.slice(0, 200)}`, violations: [], changed: 0, ms: 0 } }
  const violations = Array.isArray(j.violations) ? j.violations.filter((v): v is string => typeof v === 'string').map((v) => v.slice(0, 200)) : []
  const error = typeof j.error === 'string' ? j.error.slice(0, 500) : null
  return { ok: j.ok === true && !error && !violations.length, error, violations, changed: typeof j.changed === 'number' ? j.changed : 0, ms: typeof j.ms === 'number' ? j.ms : 0 }
}

/** Resume lisible d'une verification (pour l'IA, et garde avec la proposition pour l'utilisateur). */
export function describeCheck(r: CheckResult): string {
  if (r.error) return `Le script a echoue : ${r.error}`
  if (r.violations.length) return `Le script ne fait pas que de la 3D :\n- ${r.violations.join('\n- ')}`
  return `Script execute en ${r.ms} ms, sans erreur ; aucun script ni service hors 3D touche (${r.changed >= 0 ? '+' : ''}${r.changed} objet(s) au total).`
}
