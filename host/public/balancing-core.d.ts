// Types de balancing-core.js (module partage par le navigateur et le serveur).
export class FormulaError extends Error {}
/** lit (v), neg (a), bin (op, a, b), call (name, args), fn (name, args : une formule de jeu), ref (path). */
export interface FormulaTree { k: 'lit' | 'neg' | 'bin' | 'call' | 'fn' | 'ref'; v?: number | string | boolean; op?: string; name?: string; a?: FormulaTree; b?: FormulaTree; args?: FormulaTree[]; path?: (string | FormulaTree)[] }
export interface CoreCell { kind: string; value?: unknown; formula?: string; manual?: boolean }
export interface CoreType { kind: string; options?: string[]; enumName?: string }
export interface CoreColumn { key: string; formula?: string; type?: CoreType }
export interface CoreInput { key: string; type: CoreType; value?: unknown; optional?: boolean }
export interface CoreFormula { id: string; name: string; params: string[]; inputs: CoreInput[]; parts: { name: string; formula: string }[]; preview?: string; uses?: Record<string, string> }
export interface CoreTable { id: string; name: string; kind: 'data' | 'group' | 'vars'; columns: CoreColumn[]; rows: { key: string; cells: Record<string, CoreCell> }[]; analysis: { name: string; formula: string }[]; keyEnum?: { enumName: string; options: string[] } }
export interface CoreModel { files: { path: string; tables: CoreTable[]; formulas?: CoreFormula[] }[] }
export type CoreResult = { value: number; error?: undefined } | { error: string; value?: undefined }
export const FUNCTIONS: string[]
export function parseFormula(raw: string): FormulaTree
export function isPlainArithmetic(tree: FormulaTree): boolean
export function tidy(n: number): number
export function formulaOf(col: Partial<CoreColumn>, cell: CoreCell): string | null
export function recalc(model: CoreModel): {
  results: Map<string, CoreResult>
  result(table: string, row: string, col: string): CoreResult | undefined
  value(table: string, row: string, col: string): unknown
  analysis(table: string, index: number, row: string): CoreResult
  run(formula: string, args: Record<string, unknown>): CoreRun
}
export type CoreRun = { value: unknown; error?: undefined } | { error: string; value?: undefined }
export interface PreviewPlan { x: { key: string; values: unknown[]; numeric: boolean } | null; series: { label: string; args: Record<string, unknown> }[] }
export const MAX_SERIES: number
export function parsePreview(text: string | undefined): Record<string, string>
export function formatPreview(inputs: CoreInput[], specs: Record<string, string>): string
export function usedInputs(formula: CoreFormula): CoreInput[]
export function previewSpecs(formula: CoreFormula): Record<string, string>
export function previewPlan(formula: CoreFormula, specs: Record<string, string>): PreviewPlan
export function previewRun(calc: ReturnType<typeof recalc>, formula: CoreFormula, plan: PreviewPlan): CoreRun[][]
export function namesIn(tree: FormulaTree, out?: Set<string>): Set<string>
