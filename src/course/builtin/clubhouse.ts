import type { CourseDefinition } from '../schema.ts';
import { GENERATED_CLUBHOUSE_COURSE } from './generated-courses.ts';

/**
 * Loads a fresh clone of the 3D Clubhouse & Practice Putting Green from the
 * standard editable JSON file at `courses/clubhouse.puttputt.json`.
 *
 * To edit the Clubhouse visually, import `courses/clubhouse.puttputt.json` into
 * the in-game Course Designer, make your edits, export JSON, and replace the file!
 */
export function createClubhouseCourse(): CourseDefinition {
  if (!GENERATED_CLUBHOUSE_COURSE) {
    throw new Error(
      'Clubhouse course JSON missing. Ensure courses/clubhouse.puttputt.json exists and run `npm run sync-courses`.'
    );
  }
  return JSON.parse(
    JSON.stringify(GENERATED_CLUBHOUSE_COURSE)
  ) as CourseDefinition;
}
