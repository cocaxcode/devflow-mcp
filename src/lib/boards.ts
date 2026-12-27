import type { JiraClient } from './jira/client.js'
import type { BoardGuide, ColumnGuide, ProjectConfig } from './types.js'

export interface BoardColumnView {
  name: string
  statuses: string[]
  statusIds: string[]
  purpose?: string
  exitCriteria?: string
  requiresEvidence?: boolean
}

export interface BoardView {
  boardId: number
  name: string
  type: string
  projectKey?: string
  description?: string
  columns: BoardColumnView[]
}

export interface IssueLocation {
  boardId: number
  board: string
  column: string
  columnIndex: number
  purpose?: string
  exitCriteria?: string
  requiresEvidence?: boolean
  nextColumn: string | null
  nextColumnPurpose?: string
}

function guideFor(config: ProjectConfig, boardId: number, column: string): ColumnGuide | undefined {
  const board = config.boards?.find((b) => b.boardId === boardId)
  return board?.columns.find((c) => c.column.toLowerCase() === column.toLowerCase())
}

/** Boards of the project in Jira plus any board configured explicitly (e.g. an Inbox board of another project). */
export async function loadBoards(client: JiraClient, config: ProjectConfig): Promise<BoardView[]> {
  const found = await client.listBoards(config.jiraProjectKey)
  const ids = new Set(found.map((b) => b.id))
  for (const g of config.boards ?? []) {
    if (!ids.has(g.boardId)) {
      found.push(await client.getBoard(g.boardId))
      ids.add(g.boardId)
    }
  }
  const statusNames = await client.getStatusNames()
  const columnsByBoard = await Promise.all(found.map((b) => client.getBoardColumns(b.id)))
  const views: BoardView[] = []
  for (const [index, b] of found.entries()) {
    const columns = columnsByBoard[index]
    const guide = config.boards?.find((g) => g.boardId === b.id)
    views.push({
      boardId: b.id,
      name: b.name,
      type: b.type,
      projectKey: b.projectKey,
      ...(guide?.description ? { description: guide.description } : {}),
      columns: columns.map((c) => {
        const cg = guideFor(config, b.id, c.name)
        return {
          name: c.name,
          statusIds: c.statusIds,
          statuses: c.statusIds.map((id) => statusNames.get(id) ?? id),
          ...(cg?.purpose ? { purpose: cg.purpose } : {}),
          ...(cg?.exitCriteria ? { exitCriteria: cg.exitCriteria } : {}),
          ...(cg?.requiresEvidence ? { requiresEvidence: true } : {}),
        }
      }),
    })
  }
  return views
}

/** Where a status sits on each board (an issue can appear on several boards). */
export function locateStatus(boards: BoardView[], statusId: string): IssueLocation[] {
  const out: IssueLocation[] = []
  for (const b of boards) {
    const idx = b.columns.findIndex((c) => c.statusIds.includes(statusId))
    if (idx === -1) continue
    const col = b.columns[idx]
    const next = b.columns[idx + 1]
    out.push({
      boardId: b.boardId,
      board: b.name,
      column: col.name,
      columnIndex: idx,
      ...(col.purpose ? { purpose: col.purpose } : {}),
      ...(col.exitCriteria ? { exitCriteria: col.exitCriteria } : {}),
      ...(col.requiresEvidence ? { requiresEvidence: true } : {}),
      nextColumn: next?.name ?? null,
      ...(next?.purpose ? { nextColumnPurpose: next.purpose } : {}),
    })
  }
  return out
}

export function findColumnOfStatus(boards: BoardView[], statusId: string): Array<{ board: BoardView; column: BoardColumnView }> {
  const out: Array<{ board: BoardView; column: BoardColumnView }> = []
  for (const b of boards) {
    const column = b.columns.find((c) => c.statusIds.includes(statusId))
    if (column) out.push({ board: b, column })
  }
  return out
}

/** Upsert of a column guide; returns the new boards array (immutable). */
export function upsertColumnGuide(
  boards: BoardGuide[] | undefined,
  board: { boardId: number; name: string },
  guide: ColumnGuide,
  description?: string,
): BoardGuide[] {
  const list = (boards ?? []).map((b) => ({ ...b, columns: [...b.columns] }))
  let target = list.find((b) => b.boardId === board.boardId)
  if (!target) {
    target = { boardId: board.boardId, name: board.name, columns: [] }
    list.push(target)
  }
  target.name = board.name
  if (description !== undefined) target.description = description || undefined
  const i = target.columns.findIndex((c) => c.column.toLowerCase() === guide.column.toLowerCase())
  const clean: ColumnGuide = {
    column: guide.column,
    ...(guide.purpose ? { purpose: guide.purpose } : {}),
    ...(guide.exitCriteria ? { exitCriteria: guide.exitCriteria } : {}),
    ...(guide.requiresEvidence ? { requiresEvidence: true } : {}),
  }
  const empty = !clean.purpose && !clean.exitCriteria && !clean.requiresEvidence
  if (i === -1 && !empty) target.columns.push(clean)
  else if (i !== -1 && empty) target.columns.splice(i, 1)
  else if (i !== -1) target.columns[i] = clean
  return list.filter((b) => b.columns.length > 0 || b.description)
}

/**
 * Evidence = at least one attachment added after the issue entered its current status.
 * If the changelog does not show when it entered (very old/imported issues), any attachment counts.
 */
export function hasEvidence(state: { enteredStatusAt: string | null; attachments: Array<{ created: string }> }): boolean {
  if (!state.enteredStatusAt) return state.attachments.length > 0
  const since = Date.parse(state.enteredStatusAt)
  return state.attachments.some((a) => Date.parse(a.created) >= since)
}
