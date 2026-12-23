import type { CourseDefinition } from '../schema.ts';
import { createClubhouseCourse } from './clubhouse.ts';
import {
  GENERATED_BUILTIN_COURSES,
  GENERATED_CLUBHOUSE_COURSE,
  type BuiltinCourseCategory,
} from './generated-courses.ts';

export type { BuiltinCourseCategory };

export interface BuiltinCourseMeta {
  id: string;
  name: string;
  description: string;
  holeCount: number;
  totalPar: number;
  source: 'builtin';
  category: BuiltinCourseCategory;
  thumbnailUrl?: string;
  create: () => CourseDefinition;
}

function cloneCourseDefinition(course: CourseDefinition): CourseDefinition {
  return JSON.parse(JSON.stringify(course)) as CourseDefinition;
}

function makeMeta(
  course: CourseDefinition,
  category: BuiltinCourseCategory,
  thumbnailUrl: string | undefined,
  create: () => CourseDefinition
): BuiltinCourseMeta {
  return {
    id: course.id,
    name: course.name,
    description: course.description ?? '',
    holeCount: course.holes.length,
    totalPar: course.holes.reduce((sum, h) => sum + h.par, 0),
    source: 'builtin',
    category,
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
    create,
  };
}

/**
 * All built-in playable courses, automatically discovered from:
 *  - `courses/official/*.json`  (`category: 'official'`)
 *  - `courses/featured/*.json`  (`category: 'featured'`)
 */
export const BUILTIN_COURSES: readonly BuiltinCourseMeta[] =
  GENERATED_BUILTIN_COURSES.map(({ category, thumbnailUrl, course }) =>
    makeMeta(course, category, thumbnailUrl, () => cloneCourseDefinition(course))
  );

export const OFFICIAL_COURSES: readonly BuiltinCourseMeta[] =
  BUILTIN_COURSES.filter((c) => c.category === 'official');

export const FEATURED_COURSES: readonly BuiltinCourseMeta[] =
  BUILTIN_COURSES.filter((c) => c.category === 'featured');

export function getBuiltinCourseById(id: string): CourseDefinition | null {
  const entry = BUILTIN_COURSES.find((c) => c.id === id);
  if (entry) return entry.create();
  if (GENERATED_CLUBHOUSE_COURSE && GENERATED_CLUBHOUSE_COURSE.id === id) {
    return createClubhouseCourse();
  }
  return null;
}
