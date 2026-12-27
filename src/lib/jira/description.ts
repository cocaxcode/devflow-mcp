import { createHash } from 'node:crypto'

export type DescriptionEdit =
  | { op: 'replaceText'; path: number[]; text: string }
  | { op: 'setMarks'; path: number[]; marks: Array<{ type: string; attrs?: Record<string, unknown> }> }
  | { op: 'setTaskState'; path: number[]; state: 'TODO' | 'DONE' }
  | { op: 'replaceFragment'; find: string; replacement: string }
  | { op: 'setChecklistState'; text: string; state: 'TODO' | 'DONE' }
  | { op: 'insertNode'; path: number[]; index: number; node: Record<string, unknown> }
  | { op: 'removeNode'; path: number[] }

export function descriptionRevision(raw: unknown): string {
  return createHash('sha256').update(JSON.stringify(raw)).digest('hex')
}

export function editDescription(raw: unknown, operations: DescriptionEdit[]): unknown {
  let result = structuredClone(raw)
  if (
    typeof result !== 'string' &&
    (!result ||
      typeof result !== 'object' ||
      !('type' in result) ||
      result.type !== 'doc' ||
      !('version' in result) ||
      result.version !== 1 ||
      !('content' in result) ||
      !Array.isArray(result.content))
  ) {
    throw new Error('Descripcion vacia o ADF invalido; no se puede editar parcialmente')
  }
  for (const operation of operations) {
    if (operation.op === 'setChecklistState') {
      if (typeof result !== 'string') throw new Error('setChecklistState requiere descripcion Server de texto')
      if (!operation.text.trim() || /[\r\n]/.test(operation.text) || operation.text !== operation.text.trim())
        throw new Error('El texto del check debe ser una linea no vacia sin espacios exteriores')
      const matches: number[] = []
      const linePattern = /^(?:[\t ]*\*+[\t ]+|[\t ]*)\[([ xX])\][\t ]+([^\r\n]*?)[\t ]*$/gm
      for (const match of result.matchAll(linePattern)) {
        if (match[2] === operation.text) matches.push(match.index! + match[0].indexOf('[') + 1)
      }
      if (matches.length !== 1) throw new Error('El texto del check debe coincidir exactamente con un unico check; no encontrado o ambiguo')
      const index = matches[0]
      const current = result[index]
      const marker = operation.state === 'TODO' ? ' ' : current === 'X' ? 'X' : 'x'
      result = result.slice(0, index) + marker + result.slice(index + 1)
      continue
    }
    if (operation.op === 'replaceFragment') {
      if (typeof result !== 'string') throw new Error('replaceFragment requiere descripcion Server de texto')
      const index = result.indexOf(operation.find)
      if (index < 0 || result.indexOf(operation.find, index + 1) !== -1) throw new Error('El fragmento debe aparecer exactamente una vez')
      result = result.slice(0, index) + operation.replacement + result.slice(index + operation.find.length)
      continue
    }
    if (operation.op === 'removeNode') {
      if (!operation.path.length) throw new Error('No se puede eliminar la raiz ADF')
      let parent: unknown = result
      for (const index of operation.path.slice(0, -1)) {
        if (
          !parent ||
          typeof parent !== 'object' ||
          !('content' in parent) ||
          !Array.isArray(parent.content) ||
          index >= parent.content.length
        )
          throw new Error('Ruta ADF inexistente')
        parent = parent.content[index]
      }
      const index = operation.path[operation.path.length - 1]
      if (
        !parent ||
        typeof parent !== 'object' ||
        !('content' in parent) ||
        !Array.isArray(parent.content) ||
        index >= parent.content.length
      )
        throw new Error('Ruta ADF inexistente')
      parent.content.splice(index, 1)
      continue
    }
    let node: unknown = result
    for (const index of operation.path) {
      if (!node || typeof node !== 'object' || !('content' in node) || !Array.isArray(node.content) || index >= node.content.length) {
        throw new Error('Ruta ADF inexistente')
      }
      node = node.content[index]
    }
    if (!node || typeof node !== 'object' || !('type' in node)) throw new Error('Nodo ADF invalido')
    if (operation.op === 'insertNode') {
      if (!('content' in node) && node.type === 'paragraph' && operation.index === 0) {
        ;(node as Record<string, unknown>).content = []
      }
      if (!('content' in node) || !Array.isArray(node.content) || operation.index > node.content.length)
        throw new Error('Destino o indice ADF invalido')
      node.content.splice(operation.index, 0, structuredClone(operation.node))
    } else if (operation.op === 'replaceText') {
      if (node.type !== 'text') throw new Error('La ruta debe apuntar a un nodo ADF text')
      ;(node as Record<string, unknown>).text = operation.text
    } else if (operation.op === 'setMarks') {
      if (node.type !== 'text') throw new Error('La ruta debe apuntar a un nodo ADF text')
      if (operation.marks.length) (node as Record<string, unknown>).marks = structuredClone(operation.marks)
      else delete (node as Record<string, unknown>).marks
    } else {
      if (node.type !== 'taskItem' || !('attrs' in node) || !node.attrs || typeof node.attrs !== 'object') {
        throw new Error('La ruta debe apuntar a un taskItem con atributos')
      }
      ;(node.attrs as Record<string, unknown>).state = operation.state
    }
  }
  return result
}
