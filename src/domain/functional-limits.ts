/** Restricciones funcionales compartidas por validación y reglas de dominio. */

/** Máximo de raíces aceptadas al crear un plan; no limita su crecimiento posterior. */
export const MAX_INITIAL_ROOT_ACTIVITIES = 20;
/** Máximo de hijos directos que puede tener una raíz. */
export const MAX_SUBACTIVITIES_PER_PARENT = 20;
/** Máximo de cambios de una operación de actualización. */
export const MAX_CHANGES_PER_UPDATE = 20;
/** Longitud máxima de títulos de planes y actividades, en caracteres. */
export const MAX_TITLE_LENGTH = 120;
/** Longitud máxima de descripciones generales, en caracteres. */
export const MAX_DESCRIPTION_LENGTH = 360;
/** Longitud máxima de la descripción concisa de un plan, en caracteres. */
export const MAX_PLAN_DESCRIPTION_LENGTH = 240;
/** Longitud máxima de la descripción de actividad, en caracteres. */
export const MAX_ACTIVITY_DESCRIPTION_LENGTH = 1000;
/** Longitud máxima de identificadores de idempotencia, en caracteres. */
export const MAX_OPERATION_ID_LENGTH = 80;
/** Tamaño predeterminado de las páginas de listado e historial; no define su máximo. */
export const DEFAULT_PAGE_SIZE = 20;
/** Máximo admitido para una página de listado o historial. */
export const MAX_PAGE_SIZE = 50;
