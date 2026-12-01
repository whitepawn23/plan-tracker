/** Functional limits shared by validation and domain rules. */

/** Maximum roots accepted when creating a plan; does not limit later growth. */
export const MAX_INITIAL_ROOT_ACTIVITIES = 20;
/** Maximum number of direct children a root can have. */
export const MAX_SUBACTIVITIES_PER_PARENT = 20;
/** Maximum number of changes in one update operation. */
export const MAX_CHANGES_PER_UPDATE = 20;
/** Maximum plan and activity title length in characters. */
export const MAX_TITLE_LENGTH = 120;
/** Maximum general description length in characters. */
export const MAX_DESCRIPTION_LENGTH = 360;
/** Maximum concise plan description length in characters. */
export const MAX_PLAN_DESCRIPTION_LENGTH = 240;
/** Maximum activity description length in characters. */
export const MAX_ACTIVITY_DESCRIPTION_LENGTH = 1000;
/** Maximum idempotency identifier length in characters. */
export const MAX_OPERATION_ID_LENGTH = 80;
/** Default list and history page size; it does not define their maximum. */
export const DEFAULT_PAGE_SIZE = 20;
/** Maximum accepted list or history page size. */
export const MAX_PAGE_SIZE = 50;
