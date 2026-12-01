# Arquitectura de Plan Tracker

Plan Tracker es el nombre comercial del producto. `agent-plan-tracker`, el URI MCP Apps y los nombres de las herramientas son identificadores técnicos estables.

El producto mantiene el dominio y la persistencia compartidos entre hosts. El servidor es la autoridad sobre el estado y el progreso. El panel consume las lecturas y la selección de su vista es independiente de la activación de un plan.

## Arquitectura

Un proceso Node.js sirve MCP Streamable HTTP mediante dos listeners IPv4 en loopback. Ambos comparten el dominio, SQLite y el recurso MCP Apps del panel. Cada entrada tiene su propia ruta y resuelve su contexto por separado.

| Entrada | Dirección predeterminada | Contexto |
| --- | --- | --- |
| ChatGPT Work | `http://127.0.0.1:8787/mcp` | HMAC-SHA256 del metadato `openai/session`. |
| Codex | `http://127.0.0.1:18787/codex/mcp` | HMAC-SHA256 de `codex:v1` seguido de un byte NUL y `_meta.threadId`. La clave derivada lleva el prefijo `codex:v1:`. La entrada se habilita explícitamente. |

[Transporte](src/server/http.ts) · [Resolución de contexto](src/server/context.ts) · [Dominio](src/domain/plan-store.ts) · [Persistencia](src/storage/sqlite.ts) · [Panel](src/ui/panel.tsx)

## Integración por consumidor

- **ChatGPT Work:** utiliza la entrada Work y los metadatos `openai/session` para derivar un contexto. En desarrollo local, un túnel compatible puede conectar el host remoto con el listener de loopback. Este repositorio no define ni ofrece una URL MCP pública.
- **Codex:** utiliza la entrada Codex y `_meta.threadId` para derivar el contexto del hilo. La conexión local se configura en Codex y la entrada se habilita explícitamente.

Los metadatos de sesión e hilo aíslan el estado; no identifican ni autorizan a la persona que usa el host. El servidor no implementa autenticación de usuario ni autorización por herramienta. La distribución del código, del plugin y de la skill no implica que exista un servicio MCP público ni que el runtime pueda exponerse a Internet de forma segura.

## Contratos MCP

| Herramienta | Función |
| --- | --- |
| `plan_get` | Lee el plan activo o el indicado por UUID. El panel puede enviar su revisión conocida y pedir el catálogo de navegación. |
| `plan_list` | Enumera los planes del contexto con paginación. |
| `plan_create` | Crea y selecciona un plan con hasta 20 actividades principales iniciales y hasta 20 subactividades por padre. |
| `plan_activate` | Selecciona un plan previo del mismo contexto. Usa la revisión de selección y un identificador de operación. |
| `plan_update` | Aplica un lote ordenado de hasta 20 cambios al plan activo. Usa `expectedRevision` y `operationId`. Al omitir `planId`, usa también `expectedSelectionRevision`. |
| `plan_history` | Lee las revisiones confirmadas con paginación. Usa un UUID explícito para mantener el mismo destino si cambia la selección. |
| `plan_panel` | Abre el panel asociado al plan. Elegir otro plan en el selector cambia la vista. La activación requiere `plan_activate`. |

La revisión de contenido y la de selección avanzan de forma independiente. Una actividad en ejecución impide cambiar de plan. Si queda trabajo sin terminar, el cambio requiere `replaceUnfinished: true` tras una decisión explícita. Activar el plan ya activo conserva las revisiones.

Las actividades tienen seis estados. Un plan admite como máximo una unidad ejecutable en curso. Los estados bloqueado y aplazado requieren motivo. Las actividades terminales se reabren explícitamente cuando procede. Solo una raíz que nunca dejó el estado pendiente puede recibir su primera subactividad. Las relaciones se conservan y el reordenamiento abarca todos los miembros del grupo correspondiente.

El servidor deriva el estado y progreso de las actividades con hijos. `set_status` y `reopen_activity` sobre esas actividades devuelven `derived_status`. El progreso general cuenta las actividades principales completadas. El progreso de un padre cuenta sus subactividades completadas. Ambos excluyen las canceladas del total y devuelven 0 % si no hay elementos computables. [Esquemas](src/domain/contracts.ts) · [Jerarquía y progreso](src/domain/activity-hierarchy.ts)

El catálogo del panel consulta únicamente los campos de navegación. El listado aplica el cursor y el límite en SQLite con el orden activo primero, fecha de creación descendente y UUID descendente. La revisión de selección invalida cursores después de un cambio de selección. El servidor comprueba acceso y revisión antes de materializar un snapshot cuando la revisión coincide. El seguimiento automático del plan activo requiere distinguir el UUID además de su revisión. Dos planes diferentes pueden compartir número de revisión.

El panel consume el recurso `ui://agent-plan-tracker/v4/panel.html` y valida los datos con los esquemas compartidos. El sondeo se suspende al ocultar o cerrar el panel. Las preferencias usan el estado privado del widget si el host lo admite, con memoria como alternativa. Su conservación entre conversaciones depende del host y no forma parte de SQLite.

## Persistencia

SQLite conserva la clave HMAC, las asociaciones, las selecciones y las revisiones con su operación y snapshot. El esquema vigente es **2**. La migración desde v1 conserva los planes y revisiones, con selección inicial 0 en los contextos asociados. El índice único parcial protege el plan activo por contexto.

`BEGIN IMMEDIATE` protege las escrituras. Los lotes se aplican de forma atómica. Una operación rechazada o un reintento idempotente no agrega una revisión de contenido. Reutiliza `operationId` solo para repetir exactamente la misma solicitud. Ante conflicto, contención `storage_busy` o resultado incierto, relee y reconcilia antes de reintentar. Ante `derived_status`, retira del lote los cambios de estado de padres y reenvía los cambios válidos con otro identificador.

Durante el servicio, el `busy_timeout` de SQLite es de 10 ms por espera de bloqueo. Ante contención de escritura, el servidor puede reintentar la operación completa fuera de la transacción con pausas de 25, 50 y luego hasta 100 ms. El presupuesto para iniciar reintentos es de 5 s con hasta 32 operaciones en espera entre ambas entradas. La duración HTTP puede sumar el último intento y la entrega de la respuesta. Si SQLite abrió una transacción, solo vuelve a intentarse después de confirmar el rollback. Se conserva el identificador de operación. Al agotar el presupuesto o alcanzar el límite de espera se devuelve `storage_busy`. El cierre HTTP o del servicio cancela los reintentos pendientes. Una cancelación que el cliente maneje solo localmente, sin cerrar la solicitud de transporte, no cancela la escritura en el servidor.

Si falla `ROLLBACK` y SQLite sigue dentro de la transacción, el adaptador invalida la conexión compartida de inmediato, incluso para historial y catálogo. Ambas entradas dejan de admitir solicitudes y el servidor usa el cierre ordenado para cancelar reintentos y liberar transportes, listeners y SQLite. El `AggregateError` conserva las dos causas y excluye el reintento automático de la escritura afectada. Con diagnósticos habilitados, `storage_rollback_failed` registra sus códigos SQLite cuando están disponibles. Si la transacción ya terminó, se conserva el tratamiento habitual del error. Terminar la transacción no acredita la disponibilidad del almacenamiento.

## Seguridad y alcance

- Usa datos ficticios. El servidor carece de autenticación y autorización de aplicación. HMAC separa contextos y evita persistir identificadores del host en claro, aunque un cliente con acceso directo puede construir sus propios metadatos.
- Ambos listeners usan loopback y validan `Host` y `Origin`. Las rutas cruzadas reciben 404 y Codex exige loopback también en el socket. El despliegue público de un servicio requeriría controles de identidad y autorización que no forman parte del runtime descrito aquí.
- `manualReference` permite únicamente la recuperación excepcional de lectura de un snapshot Work por UUID desde el panel, incluso sin contexto Work. Puede resolver un plan de otro contexto Work, pero no concede historial, escritura, activación ni catálogo; los recursos ajenos de Codex quedan ocultos. Codex rechaza `manualReference` y restringe los planes al hilo.
- El límite HTTP común es 2.856.960 bytes y devuelve 413 al excederse. Incluye el presupuesto para la creación máxima en JSON y la envoltura MCP. Protege la base y los respaldos como datos privados, pues contienen la clave HMAC.
- Con diagnóstico habilitado, se deriva una etiqueta HMAC con una clave aleatoria propia de cada listener que se descarta al reiniciar. Los eventos de un contexto conservan su correlación dentro de esa entrada y ejecución, sin un directorio de etiquetas en memoria.
- En la etapa 10 se verificó el aislamiento ordinario entre conversaciones Work, hilos Codex y ambos consumidores. Los accesos manuales Work→Work quedaron limitados a lectura excepcional; Work→Codex y las recuperaciones manuales desde Codex fueron rechazados. La implementación no autentica usuarios; cualquier futura exposición multiusuario requiere diseñar y validar autenticación y autorización por usuario.

## Versiones vigentes

| Elemento | Versión o identificador |
| --- | --- |
| Runtime MCP y versión visible del panel | 0.1.1. La compilación del panel lee `package.json`. |
| Plugin | Su versión pertenece al manifiesto y al paquete preparado para cada host; es independiente del runtime. |
| Identificación anunciada por el servidor MCP | 0.1.1, leída de `package.json` por el servidor. |
| Recurso MCP Apps | `ui://agent-plan-tracker/v4/panel.html`. |
| Contratos funcionales | Esquemas compartidos por servidor y panel, sin versión SemVer propia declarada. La versión negociada del protocolo MCP es independiente. |
| Esquema SQLite | 2, mediante `PRAGMA user_version`. |

El SemVer del runtime identifica el servidor y el panel. El plugin se versiona por separado en su manifiesto; la skill conserva su propio contenido y no constituye un servidor. Cambia la URI del panel solo cuando una incompatibilidad del recurso o de sus datos lo justifique. Incrementa el esquema SQLite únicamente mediante una migración.
