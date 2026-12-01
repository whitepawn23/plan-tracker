# Plan Tracker

Plan Tracker ayuda a agentes a registrar trabajos con hitos en ChatGPT Work y Codex. El servidor MCP conserva planes, actividades, estados, progreso e historial en SQLite; el panel MCP Apps permite seguir el plan activo, cambiar la vista a planes anteriores y ajustar preferencias.

La marca usa `design/channel.svg` como recurso maestro. Los assets cuadrados SVG/PNG del plugin mantienen su geometría y color para el compositor y el icono de lista. El nombre visible es Plan Tracker; se mantienen el paquete `agent-plan-tracker`, el alias MCP y los URI técnicos existentes.

El runtime MCP y el panel comparten la versión **0.1.1** definida en `package.json`. El producto no ofrece un endpoint MCP público y el servidor no autentica usuarios ni autoriza herramientas; esta documentación no describe un servicio público listo para uso multiusuario.

Consulta [ARCHITECTURE.md](ARCHITECTURE.md) para conocer los componentes, contratos y restricciones de seguridad.

## Licencia y atribuciones

Copyright 2026 Javier Linares Garcia. Identidad pública del desarrollador: **JLinG**.

El código original de Plan Tracker se distribuye bajo Apache License 2.0 (`Apache-2.0`). Consulta el texto íntegro en [LICENSE](LICENSE). Las dependencias y demás componentes de terceros conservan sus licencias y atribuciones, recogidas en [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

La marca, el logotipo y la identidad gráfica propios de Plan Tracker tienen derechos reservados. Esta reserva incluye el icono Channel y sus variantes en `design/` y `plugin/assets/`. Mostrar o incorporar estos recursos en el panel, el plugin o el repositorio no los licencia bajo Apache-2.0. Su uso, modificación o redistribución requiere autorización del titular, salvo los usos permitidos por la ley aplicable o por la sección 6 de Apache License 2.0. Esta reserva se aplica a los recursos propios de marca y no altera los permisos otorgados por las licencias de terceros.

## Componentes e integraciones

| Componente | Función | Ubicación |
| --- | --- | --- |
| Runtime | Servidor MCP, dominio, persistencia SQLite y recurso del panel. | `src/` |
| Plugin | Metadatos e identidad visual para el host; su versión es independiente de la del runtime. La asociación con la aplicación registrada se prepara durante el empaquetado. | `plugin/plugin.json`, `plugin/assets/`, `scripts/stage-plugin.mjs` |
| Skill | Instrucciones para que un agente decida cuándo registrar hitos y cómo mantener el plan. No contiene el servidor MCP ni sustituye su configuración. | `plugin/skills/track-agent-execution/SKILL.md` |
| Codex | Configura el listener local y, por separado, instala la skill en el ámbito del proyecto. | `.codex/config.toml`, `.agents/skills/` |
| ChatGPT Work | Requiere una integración de host asociada al plugin y un servidor MCP alcanzable desde el host. Este repositorio no proporciona una URL pública. | Configuración del host |

El runtime usa Node.js 24 o posterior y SQLite incluido en Node.js. Ambos listeners se limitan a loopback por defecto. Work alojado de forma remota no puede alcanzar directamente un listener local; las pruebas locales pueden usar un mecanismo de túnel compatible con el host. Codex local se conecta al listener habilitado en el equipo. Consulta [ARCHITECTURE.md](ARCHITECTURE.md) para los límites de identidad y transporte.

## Instalación y configuración

### Desarrollo local: instalación y compilación

Desde la raíz del checkout, con Node.js 24 o posterior y npm. El lockfile fija las dependencias; la compilación genera el servidor y el panel:

```powershell
npm ci
npm run build
npm start
```

| Variable de entorno | Valor predeterminado y efecto |
| --- | --- |
| `PLAN_TRACKER_PORT` | `8787`. Puerto de Work. Coordina cualquier cambio con el destino del túnel. |
| `PLAN_TRACKER_CODEX_PILOT` | `0`. Usa `1` para habilitar la entrada Codex. |
| `PLAN_TRACKER_CODEX_PORT` | `18787`. Debe diferir del puerto Work y de `8787`, reservado para el túnel. |
| `PLAN_TRACKER_DB_PATH` | `data/plans.sqlite` en el arranque desde la compilación estándar. Usa una ruta absoluta al ejecutar una compilación preparada en otro directorio. |
| `PLAN_TRACKER_DIAGNOSTICS` | Desactivado. Usa `1` para registrar herramienta, entrada, etiqueta de contexto, resultado y revisión cuando corresponda. |

El servidor funciona sin `OPENAI_API_KEY`. Con `Ctrl+C` o `SIGTERM` se cierran los listeners, el transporte y SQLite. Si falla el arranque de un listener, el proceso libera los recursos abiertos. [Punto de entrada](src/server/main.ts)

### Artefactos locales y estado de distribución

`npm pack --pack-destination dist` crea un archivo local según la lista `files`, pero `package.json` mantiene `private: true`: no es una publicación habilitada en npm. El generador del ZIP de runtime depende de una base aprobada que vive en `dist/`, directorio local ignorado por Git; no es una construcción pública reproducible desde un checkout limpio. No distribuyas esos artefactos como releases públicos.

`package.json` conserva `private: true` porque la publicación en npm está fuera del alcance actual. El perímetro candidato incluye README, arquitectura, metodología y resultados agregados de benchmarks revisados, scripts, skill y los recursos gráficos autorizados por el titular para la distribución del producto. Excluye documentación operativa privada, `dist/`, bases SQLite, manifiestos con metadatos de máquina, salidas crudas de CLI y evaluaciones sin sanitizar. La distribución pública aprobada se preparará en un repositorio GitHub nuevo. El historial privado se conserva en su repositorio de origen. Los destinos públicos para repositorio, documentación y benchmarks siguen pendientes.

### Recuperación tras un fallo de rollback

Si falla el rollback y la transacción sigue abierta, el servicio cierra ambas entradas. Revisa el error y, si están habilitados los diagnósticos, el evento `storage_rollback_failed`. Espera a que termine el cierre y confirma que el almacenamiento vuelve a estar disponible y que se resolvió cualquier fallo subyacente antes de arrancar con la misma configuración y base de datos.

Tras reiniciar, vuelve a conectar el cliente y consulta el plan, la selección y el historial confirmado que correspondan antes de reenviar una escritura de resultado incierto. Si ya se aplicó, da la operación por confirmada. Si procede repetir exactamente la solicitud original, conserva el mismo `operationId` y todos sus argumentos. Si al reconciliar necesitas cambiar la solicitud, usa las revisiones vigentes y un identificador nuevo.

### ChatGPT Work

La integración requiere un plugin registrado y una conexión MCP admitida por el host. La instancia debe ser alcanzable desde ChatGPT Work; el listener local no es un endpoint público. Para desarrollo local se puede emplear un túnel compatible con el host, siguiendo la [guía oficial de Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels). El repositorio no distribuye credenciales, IDs registrados ni un endpoint compartido.

### Codex Desktop y CLI

Antes de arrancar, configura `PLAN_TRACKER_CODEX_PILOT=1` para habilitar el listener Codex. En la configuración del proyecto, añade la conexión local y copia la [skill](plugin/skills/track-agent-execution/SKILL.md) a `.agents/skills/track-agent-execution/SKILL.md`. Ajusta la URL si configuras otro puerto.

```toml
[mcp_servers.agent_plan_tracker]
url = "http://127.0.0.1:18787/codex/mcp"
```

En CLI también se puede aplicar la URL por invocación con `-c`. En Codex, `threadId` debe ser Unicode válido, no vacío ni compuesto solo de espacios, con un máximo de 1024 unidades UTF-16. La presencia simultánea de `openai/session` se rechaza. `sessionId` queda fuera de la identidad.

## Uso

Una solicitud de ejecución con hitos verificables puede activar la skill de forma natural, incluso si el entregable es textual. Las preguntas sencillas y las propuestas de trabajo futuro quedan fuera del seguimiento. El agente busca primero el plan existente, abre el panel al iniciar un seguimiento nuevo y registra el progreso real. En Codex evita duplicar el seguimiento en `update_plan`.

En **Configuración**, el panel muestra la marca y «Versión del panel», que corresponde a la versión del runtime definida en `package.json`; no representa la versión del plugin de cada host. Los enlaces públicos a repositorio, documentación y benchmarks se añadirán cuando existan destinos confirmados.

Consulta la [arquitectura y los contratos](ARCHITECTURE.md) para integrar un cliente MCP.

## Operación

Antes de actualizar una instancia operativa, toma un respaldo consistente con la API de backup de SQLite. Adapta la ruta a la base configurada y usa un archivo de destino nuevo.

```powershell
node --input-type=module -e 'import { DatabaseSync, backup } from "node:sqlite"; const db = new DatabaseSync(process.argv[1], { readOnly: true }); try { await backup(db, process.argv[2]); } finally { db.close(); }' 'data/plans.sqlite' ('data/plans-before-' + (Get-Date -Format 'yyyyMMdd-HHmmssfff') + '.sqlite')
```

Comprueba integridad, claves foráneas, versión de esquema e inventario antes y después de actualizar. Conserva la compilación anterior y el respaldo previo a cualquier migración. Para revertir solo la habilitación de Codex, arranca con `PLAN_TRACKER_CODEX_PILOT=0` y conserva la ruta SQLite, el puerto Work y el túnel. [Migraciones](src/storage/migrations.ts)

## Desarrollo y pruebas

```powershell
npm ci
npm run build
npm test
```

La suite visual requiere Chromium o Chrome. El ejecutor acepta la ruta del navegador como primer argumento o mediante `CHROMIUM_PATH`:

```powershell
$env:CHROMIUM_PATH = 'ruta/al/ejecutable-de-Chromium'
node tests/browser/panel-visual.mjs
```

`npm test` compila y descubre recursivamente las suites Node. Las reglas puras están en `tests/unit/domain/`; MCP, transporte y persistencia están en `tests/integration/`; las interacciones visibles están en `tests/browser/`. El host de panel simula el iframe y el puente MCP Apps, y utiliza datos sintéticos; no representa un host real. La suite de navegador necesita la compilación y Chromium. Las configuraciones `tsconfig.json` y `tsconfig.ui.json` separan emisión de servidor/pruebas y validación de tipos de la interfaz. Para verificaciones manuales, usa puertos libres y una SQLite desechable mediante `PLAN_TRACKER_DB_PATH`.

[Pruebas de dominio](tests/unit/domain/activity-updates.test.ts) · [Contrato MCP](tests/integration/server/mcp.test.ts) · [Transporte](tests/integration/server/transport.test.ts) · [SQLite](tests/integration/storage/sqlite.test.ts) · [Host simulado](tests/browser/panel-host.html) · [Ejecutor visual](tests/browser/panel-visual.mjs)

La suite del producto usa fixtures locales sintéticos. Las comprobaciones de los archivos operativos se ejecutan por separado desde el repositorio privado.

La instalación reproducible se apoya en el lockfile. El override de Zod hace que `@openai/mcp-extensions` use la misma versión 4.6.6 fijada por el producto. [Dependencias](package.json) · [Lockfile](package-lock.json)

## Roadmap

| Etapa | Estado |
| --- | --- |
| 1–7. Etapas previas | Completadas. |
| 8.1 Diagnóstico técnico integral | Completada. |
| 8.2 Remediación técnica | Cerrada. |
| 8.3 Optimización de la skill | Cerrada. La skill fuente se conserva en `plugin/skills/track-agent-execution/SKILL.md`. |
| 8.4 Consolidación documental | Línea base documental y versionado consolidados. |
| 8.5 Benchmarks del software | Completada, incluido el cierre operativo. [Metodología y comandos](BENCHMARKS.md). |
| 8.6 Benchmarks de integración con IA | Aplazada por restricciones presupuestarias. Se conserva la matriz CLI reducida ejecutada, sus datos, scripts, limitaciones y validaciones pendientes para publicación futura. [Protocolo y resultados](BENCHMARKS.md). |
| 8.7 Calidad de código, refactorización y validación final | Completada y aceptada por el responsable de arquitectura. |
| 9. Validación de despliegue | Bloqueada para cierre operativo. No representa una preparación para servicio público. |
| 10. Auditoría del despliegue y regresión | Aceptada formalmente; regresión 10.2 y siete escenarios de integración/aislamiento 10.3 ejecutados. |
| 11. Autenticación y seguridad de acceso | Aplazada. No se ha implementado autenticación de usuario ni autorización por herramienta; el servicio no está preparado para ofrecer acceso público multiusuario. |
| 12. Preparación de publicación | 12.1 completada. 12.2 bloqueada únicamente por confirmar destinos públicos para sus enlaces. 12.3 completada. 12.4 en ejecución. |

Las instrucciones permanentes para contribuciones están en [AGENTS.md](AGENTS.md).
