import { randomUUID } from 'node:crypto'

export interface DescriptionNode {
  type: string
  text?: string
  attrs?: Record<string, string | number>
  content?: DescriptionNode[]
}

/** Limited, line-oriented Markdown: task shortcuts, ATX headings, flat bullet/number lists.
 * All other syntax (including inline Markdown and indentation) is retained literally.
 * Blank lines become empty paragraphs; tasks contain inline text, not paragraphs.
 */
export function markdownDescription(source: string): {
  adf: { type: 'doc'; version: 1; content: DescriptionNode[] }
  tasks: { total: number; done: number }
} {
  const content: DescriptionNode[] = []
  const tasks = { total: 0, done: 0 }
  const inline = (text: string): DescriptionNode[] => (text ? [{ type: 'text', text }] : [])
  let fence: { marker: string; length: number } | null = null
  for (const line of source.split(/\r\n|\r|\n/)) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence || delimiter) {
      content.push({ type: 'paragraph', content: inline(line) })
      if (!fence && delimiter) fence = { marker: delimiter[1][0], length: delimiter[1].length }
      else if (fence && delimiter && delimiter[1][0] === fence.marker && delimiter[1].length >= fence.length && !delimiter[2].trim())
        fence = null
      continue
    }
    const task = /^(?:- )?\[(| |x|X)\][\t ]+(.*)$/.exec(line)
    if (task) {
      let list = content.at(-1)
      if (list?.type !== 'taskList') {
        list = { type: 'taskList', attrs: { localId: randomUUID() }, content: [] }
        content.push(list)
      }
      const done = /x/i.test(task[1])
      list.content!.push({ type: 'taskItem', attrs: { localId: randomUUID(), state: done ? 'DONE' : 'TODO' }, content: inline(task[2]) })
      tasks.total++
      if (done) tasks.done++
      continue
    }
    const heading = /^(#{1,6}) (.*)$/.exec(line)
    if (heading) {
      content.push({ type: 'heading', attrs: { level: heading[1].length }, content: inline(heading[2]) })
      continue
    }
    const bullet = /^[-*+] (.*)$/.exec(line)
    const ordered = /^(\d+)\. (.*)$/.exec(line)
    if (bullet || ordered) {
      const type = bullet ? 'bulletList' : 'orderedList'
      let list = content.at(-1)
      // Preserve explicit numbering: only group consecutive ordered numbers.
      if (list?.type !== type || (ordered && Number(ordered[1]) !== Number(list.attrs?.order) + list.content!.length)) {
        list = { type, ...(ordered ? { attrs: { order: Number(ordered[1]) } } : {}), content: [] }
        content.push(list)
      }
      list.content!.push({ type: 'listItem', content: [{ type: 'paragraph', content: inline(bullet ? bullet[1] : ordered![2]) }] })
      continue
    }
    content.push({ type: 'paragraph', content: inline(line) })
  }
  return { adf: { type: 'doc', version: 1, content }, tasks }
}
