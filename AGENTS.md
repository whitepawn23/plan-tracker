# Instrucciones del repositorio

- Inspecciona la implementación y sus contratos antes de editar. Limita el cambio a la tarea autorizada y reutiliza las dependencias y mecanismos existentes.
- Preserva las reglas del dominio, la atomicidad, el historial y la compatibilidad de planes persistidos. Consulta ARCHITECTURE.md antes de cambiar contratos, persistencia o límites de seguridad.
- Usa datos ficticios, puertos de prueba y almacenamiento desechable. No incorpores secretos, configuraciones privadas, bases operativas, respaldos, logs, dependencias instaladas ni artefactos generados.
- Verifica los cambios con las comprobaciones pertinentes de compilación, contratos, transporte, persistencia o panel. Registra qué verificaste y qué queda pendiente. Ejecuta pruebas en hosts reales solo cuando el alcance lo autorice.
- Antes de preparar un commit revisa el diff, los archivos preparados y las reglas de exclusión. Realiza commits, push, publicación y cambios operativos solo con autorización expresa.
- Mantén README.md como guía de producto y operación, ARCHITECTURE.md como referencia de contratos y decisiones vigentes, y este archivo como instrucciones permanentes del repositorio. Mantén las instrucciones de uso de la skill en su propio archivo.

## Convenciones de desarrollo

### Diseño y límites de responsabilidad

- Aplica SOLID al servicio de responsabilidades concretas: cada módulo debe tener un motivo principal para cambiar; las dependencias entre dominio, transporte, interfaz y almacenamiento deben apuntar mediante contratos explícitos; las implementaciones deben poder sustituirse en los límites que ya necesita el producto. Introduce una abstracción cuando resuelva una necesidad concreta y justificada; evita capas e interfaces sin propósito comprobable.
- Mantén reglas de negocio deterministas en `src/domain`. La coordinación de operaciones, validación de precondiciones e invariantes pertenece al dominio; HTTP/MCP adapta entradas y salidas; `src/storage` ejecuta consultas y conserva datos. No dupliques reglas entre estas fronteras.
- Mantén conceptualmente claros los contratos compartidos de dominio, la validación y la representación de transporte. No es obligatorio duplicar tipos o archivos si una misma definición satisface esos límites; no cambies un contrato persistido o público por conveniencia de organización.
- Usa funciones pequeñas con nombres que expresen intención, retornos tempranos para errores y tipos de unión para resultados con estados distintos. Evita booleanos posicionales ambiguos, mutación compartida accidental, duplicación y comentarios que solo repitan el código.
- Extrae un módulo cuando tenga una responsabilidad identificable, un límite de cambio estable y dependencias claras; el tamaño por líneas por sí solo no justifica una división.

### TypeScript, JavaScript y nombres

- Conserva `strict: true`, ESM y los modos de resolución ya configurados. Prefiere `unknown` a `any`, estrechamiento explícito, tipos derivados de contratos existentes y `import type` para dependencias exclusivamente tipadas. No suprimas errores del compilador sin una justificación local documentada.
- Escribe JavaScript moderno y ESM en `.mjs`; usa `async`/`await` y propaga errores con su causa cuando la operación sea asíncrona. No conviertas errores inesperados en éxitos ni ocultes fallos de limpieza.
- Usa `PascalCase` para tipos, clases y componentes; `camelCase` para valores, funciones y métodos; `UPPER_SNAKE_CASE` solo para constantes globales realmente inmutables. Los nombres de archivo usan `kebab-case` y describen la responsabilidad concreta.
- Mantén identificadores, nombres de archivo y mensajes técnicos del protocolo en inglés. Escribe en español la documentación técnica del código y la documentación de producto existente.
- Evita magic strings y magic numbers que representen estados, contratos, reglas, restricciones o configuraciones significativas. Prefiere constantes tipadas y tipos derivados cuando permitan mantener una única fuente de verdad.
- Centraliza valores según su responsabilidad y ámbito de uso, con nombres que expresen intención y unidades cuando corresponda. Distingue restricciones funcionales de configuraciones operativas.
- No agrupes constantes inconexas en archivos globales genéricos ni sustituyas literales triviales suficientemente expresivos. No modifiques valores serializados ni contratos públicos por razones de refactorización.

### Documentación del código

- Usa TSDoc en todo archivo TypeScript o TSX y JSDoc en JavaScript cuando aporte propósito, contrato o tipos. Cada módulo comienza con un bloque de documentación en español que explica su responsabilidad y los límites relevantes.
- Documenta todas las clases, constructores, interfaces y tipos relevantes, funciones declaradas, componentes, custom hooks y métodos públicos y privados. En declaraciones sencillas basta una frase concisa. Explica parámetros y resultados cuando no sean obvios; añade precondiciones, invariantes, errores, efectos secundarios, concurrencia, límites transaccionales y ciclo de vida de recursos cuando apliquen.
- Los comentarios dentro de una función se reservan para decisiones o restricciones no evidentes, especialmente orden de operaciones, reintentos, limpieza, compatibilidad y seguridad. Actualiza o elimina comentarios que contradigan el comportamiento.
- Documenta fixtures y simulaciones en el propio archivo o junto a su constructor: datos ficticios, comportamiento modelado, límites y diferencias respecto del host real. Cada prueba describe el comportamiento o invariante que protege mediante su nombre y aserciones; explica solo la preparación no obvia.
- En scripts y configuraciones documenta propósito, entradas, salidas, efectos sobre archivos/procesos y condiciones de ejecución. En SQL complejo explica el invariante de dominio que consulta o protege, no la sintaxis SQL línea por línea.
- No dupliques en comentarios reglas de dominio ya explicadas en `ARCHITECTURE.md`, instrucciones de operación de `README.md` ni el procedimiento de uso de una skill. Enlaza o resume solo el detalle que necesita quien mantiene el código local.

### React y panel

- Mantén componentes enfocados en composición y presentación. Extrae componentes o hooks cuando encapsulen estado, ciclo de vida, integración con el host o una región visual con cohesión propia; mantén el estado en el ancestro común mínimo que coordine a sus consumidores.
- Los custom hooks empiezan con `use`, llaman hooks solo en el nivel superior y exponen una API tipada pequeña. Cada componente conserva su estado visual local; evita que un hook de sesión asuma decisiones de presentación.
- Usa `useEffect` para sincronizar con sistemas externos y proporciona limpieza simétrica para listeners, timers, suscripciones y transportes. Incluye todas las dependencias reactivas. Si el efecto depende de una acción del usuario, ejecuta esa acción desde el manejador; deriva durante el render los valores calculables desde props o estado, sin duplicarlos mediante efectos.
- Prefiere estado local controlado y datos derivados. Usa `useMemo`/`useCallback` cuando aporten un beneficio medido o una estabilidad referencial necesaria y justificada. No definas componentes dentro de otros componentes ni agregues una capa de estado global para datos limitados al panel.
- Conserva accesibilidad semántica: controles nativos, nombres accesibles, foco predecible y estados anunciados. No introduzcas SSR, Next.js, server components ni APIs del framework que el producto no usa.
- La skill local `vercel-react-best-practices` se consulta selectivamente para riesgos reales del panel (efectos, estado derivado, renders o bundle); no convierte sus reglas específicas de Next.js en requisitos del producto. Distingue en los informes si Codex mostró la skill en su inventario y si se leyó/invocó expresamente: lo primero no acredita lo segundo.

### Node.js, errores, concurrencia y seguridad

- Mantén el código bloqueante fuera de rutas críticas de I/O salvo que la API síncrona sea una decisión explícita y acotada, como el adaptador `node:sqlite` actual. No mantengas recursos abiertos más allá de su propietario; el propietario define cierre, abortado y manejo de errores.
- Conserva las causas originales al traducir errores. Convierte a errores de dominio/protocolo solo los casos conocidos; no expongas rutas, metadatos privados, SQL ni secretos en respuestas o diagnósticos.
- Define explícitamente quién puede modificar cada estado compartido y qué revisión/clave de idempotencia protege una operación concurrente. Reintenta solo errores transitorios identificados, con límite y cancelación, y únicamente después de abandonar la transacción anterior.
- Valida datos en los límites de confianza. Mantén las restricciones de loopback, `Host`, `Origin`, límites de cuerpo y aislamiento de contexto. No agregues acceso de red o privilegios por defecto.
- Para listeners, conexiones, timers, streams y procesos hijos, documenta el propietario y libera recursos tanto en éxito como en error, incluyendo el arranque parcial.

### Dominio, SQLite y persistencia

- Usa tipos de contratos en los límites de almacenamiento; valida JSON persistido antes de devolverlo al dominio. Convierte tipos de SQLite de manera explícita y comprueba rangos enteros antes de asumir precisión de `number`.
- Usa parámetros enlazados para valores SQL. No interpoles valores externos en consultas; la interpolación de identificadores solo es admisible para valores internos constantes y revisados.
- El límite de cada transacción debe ser visible en el método que coordina la operación. Una escritura completa, su selección asociada y su revisión deben conservar la atomicidad e idempotencia actuales. No hagas `await` mientras una transacción síncrona está abierta.
- Separa en futuras refactorizaciones las reglas de negocio del mecanismo de transacción solo si puede preservarse el orden atómico mediante una interfaz explícita. El adaptador SQLite es responsable de conexión, migraciones, consultas, conversión/validación de filas y errores del motor; esas responsabilidades pueden distribuirse internamente si un límite de cambio concreto lo justifica y se conservan las garantías transaccionales.
- Toda migración es incremental y conserva datos e historial existentes. Las consultas con JSON, orden/paginación o restricciones de seguridad documentan el invariante que implementan.

### Pruebas, scripts y organización

- Organiza las pruebas por tipo y responsabilidad: unitarias para reglas puras del dominio; integración para MCP, transacciones, migraciones y persistencia; transporte para listeners y ciclo de vida; navegador para interacciones visibles del panel. Aísla fixtures y helpers por suite y no compartas estado mutable entre casos.
- Cada prueba verifica un resultado observable y un invariante. Las pruebas de SQLite usan bases temporales o en memoria; las de transporte usan puertos asignados por el sistema; las simulaciones de navegador indican qué API del host representan. Ninguna prueba se conecta a un servicio real salvo autorización explícita.
- Ubica scripts de construcción y empaquetado en `scripts/`; los benchmarks y sus resúmenes reproducibles deben quedar agrupados bajo `scripts/benchmarks/` si una futura reorganización lo aprueba. Sus salidas permanecen en `dist/` u otros directorios ignorados y nunca se versionan como evidencia accidental.
- No mezcles suites unitarias, de integración y navegador en un archivo si sus fixtures, recursos o causas de fallo son independientes. Divide suites por responsabilidad demostrable, no por umbrales de líneas.
- Antes de aceptar una reorganización, actualiza de forma conjunta `tsconfig*.json`, scripts de `package.json`, rutas relativas de imports/fixtures, referencias en `README.md` y `ARCHITECTURE.md`, scripts de build/staging/benchmark, exclusiones de `.gitignore` y cualquier selección de archivos de empaquetado. Comprueba que el paquete siga incluyendo solo sus artefactos públicos previstos.
- Para cambios de código ejecuta la compilación y las pruebas afectadas por el límite modificado. Para esta verificación no se requieren dependencias nuevas: usa las herramientas ya declaradas. No repitas validaciones funcionales recientes si el cambio es solo documental y no las afecta.
