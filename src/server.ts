import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Storage } from './lib/storage.js'
import { registerAttachmentTools } from './tools/attachments.js'
import { registerProjectTools } from './tools/project.js'
import { registerJiraTools } from './tools/jira.js'
import { registerGitTools } from './tools/git.js'
import { registerFlowTools } from './tools/flow.js'
import { registerRuleTools } from './tools/rule.js'
import { registerWorkflowTools } from './tools/workflow.js'
import { registerBoardTools } from './tools/board.js'

declare const __PKG_VERSION__: string

const VERSION = typeof __PKG_VERSION__ !== 'undefined' ? __PKG_VERSION__ : '0.0.0'

const INSTRUCTIONS = `devflow-mcp conecta Jira con GitHub/GitLab para automatizar tu workflow de desarrollo.

Cada tool funciona de forma independiente. El usuario puede pedir flows guardados con df_flow_list y df_flow_get para ver secuencias de pasos predefinidas y pedirte que los ejecutes.

PROYECTOS:
- Cada proyecto tiene paths (scopes) — directorios fisicos que pertenecen a ese proyecto.
- Un directorio fisico solo puede ser scope de un proyecto.
- df_project_list muestra DEFAULT (por scope del CWD) y ACTIVE (de sesion).
- Al reiniciar, el active vuelve al default (el del scope).
- df_project_switch cambia el active de sesion (no persiste).

COMPORTAMIENTO:
- df_checkout y df_branch bloquean si hay cambios sin commitear o commits que no estan en ningun remote. Si pasa, avisa al usuario.
- devflow nunca configura upstream: df_branch crea con --no-track, df_checkout de remotas crea rama local sin tracking y df_push empuja a la rama del mismo nombre en el remote del proyecto.
- Para saber en que punto esta la tarea usa primero df_status (rama, issue deducido de la rama, cambios, commits sin subir, PR y checks).
- df_commit antepone la clave del issue; df_pr exige la rama subida y antepone la clave al titulo; df_finish limpia la rama tras el merge.
- df_pr, df_commit, df_worklog, df_finish y df_assign requieren confirm:true; sin confirm devuelven preview que debes ensenar al usuario.
- Si una respuesta trae "warnings" (reglas en modo warn), comunicaselos al usuario.
- Flows por defecto: start-task (empezar tarea), pr-ready (PR listo) y finish-task (tras el merge).
- Tableros: un proyecto puede tener varios tableros (ej: Inbox, Development), cada uno con sus columnas. Antes de mover un issue consulta df_boards: dice en que columna esta, para que sirve, que exige para salir (exitCriteria) y cual es la siguiente. Cumple el exitCriteria antes de proponer moverlo y pregunta al usuario; nunca lo muevas por tu cuenta.
- Evidencias (ej: columna Demo): sube la(s) captura(s) con df_upload_attachments y referencialas con df_comment_attachments en un comentario breve (ej: "Captura"); solo lo necesario. Si la columna tiene requiresEvidence, df_transition bloquea hasta que haya un adjunto nuevo.
- Si el usuario explica que significa una columna o que hace falta para salir de ella, guardalo con df_board_guide.
- PR/MR: siempre de la rama desarrollada contra main/master; no pases base salvo que el usuario pida otra rama. Para dejar el enlace en Jira usa df_pr_comment (formato del proyecto, ej: "MR FRONT PRO -> url").
- Nunca cierres ni resuelvas un issue (ni mergees) salvo peticion expresa: no escribas "Closes/Fixes PROJ-1" ni #done en commits, PR o comentarios. allowClose solo si el usuario lo pide.
- df_transition, df_branch, df_push, df_merge, df_comment, df_update_description y df_edit_description requieren confirm:true para ejecutar.
- Para preservar formato usa df_get_description y df_edit_description: inspecciona el preview y confirma con revision y confirmationToken del mismo preview.
- df_update_description reemplaza toda la descripcion y su formato; solo permite issues asignados al usuario actual.
- df_checklist_fields y df_get_checklist solo leen custom fields. df_update_checklist requiere preview y confirm:true con revision y confirmationToken exactos; nunca edita description.
- Checklists: proveedor smart-checklist-dc y fieldId explicitos por llamada, solo opt-in si el administrador confirma Smart Checklist DC y su campo. No identificar plugin por nombre de campo ni por [] + espacio en el editor. No seleccionar automaticamente ni cambiar config del proyecto.
- Adjuntos: df_attachments y df_read_attachment son lectura sin requisito de ownership. Las imagenes raster se entregan como imagen MCP real; TXT/CSV/JSON UTF-8 como texto y archivo, PDF/DOCX/otros solo archivo local, sin OCR ni parser.
- df_upload_attachments solo acepta paths absolutos explicitos del usuario; nunca buscar/inferir archivos ni subir credenciales. Preview no lee contenido. Subidas y df_comment_attachments requieren ticket propio, preview y confirmationToken vigente de un solo uso; confirma exactamente la seleccion del usuario.
- Para subir y comentar: primero upload verificado, luego preview/confirm de comentario con los IDs existentes. Si falla comentario o verificacion no repetir subidas; informar parciales y releer Jira. Cloud usa enlaces ADF, Server wiki links; no inventar nodos media.
- df_issue, df_find_branch y df_statuses solo leen datos, sin efectos secundarios.
- El usuario puede configurar reglas (df_rule_create/list/toggle/update/delete) que bloquean o advierten sobre acciones. Las que tienen match las aplica el servidor; las advisory (sin match) debes respetarlas tu: consultalas con df_rule_list cuando sea relevante.

CREDENCIALES — REGLA CRITICA:
- NUNCA inventes ni asumas credenciales (emails, tokens, passwords, URLs de Jira).
- Si df_project_setup o df_project_update necesitan datos que no tienes, PREGUNTA AL USUARIO.
- No uses emails de otros contextos (memoria, archivos, variables de entorno) como credenciales de Jira.
- Los tokens y API keys son secretos que solo el usuario conoce. Siempre pide que los proporcione.`

export function createServer(storageDir?: string): McpServer {
  const server = new McpServer(
    {
      name: 'devflow-mcp',
      version: VERSION,
    },
    {
      instructions: INSTRUCTIONS,
    },
  )

  const storage = new Storage(storageDir)

  registerAttachmentTools(server, storage)
  registerProjectTools(server, storage)
  registerJiraTools(server, storage)
  registerGitTools(server, storage)
  registerFlowTools(server, storage)
  registerRuleTools(server, storage)
  registerWorkflowTools(server, storage)
  registerBoardTools(server, storage)

  return server
}
