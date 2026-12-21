import type { CourseDefinition } from '../schema.ts';
import { createClubhouseCourse } from './clubhouse.ts';
import { createCoastalBreezeCourse } from './courses/coastal-breeze.ts';
import { GENERATED_JSON_COURSES } from './generated-courses.ts';

export interface BuiltinCourseMeta {
  id: string;
  name: string;
  description: string;
  holeCount: number;
  totalPar: number;
  source: 'builtin';
  create: () => CourseDefinition;
}

function cloneCourseDefinition(course: CourseDefinition): CourseDefinition {
  return JSON.parse(JSON.stringify(course)) as CourseDefinition;
}

function makeMeta(
  course: CourseDefinition,
  create: () => CourseDefinition
): BuiltinCourseMeta {
  return {
    id: course.id,
    name: course.name,
    description: course.description ?? '',
    holeCount: course.holes.length,
    totalPar: course.holes.reduce((sum, h) => sum + h.par, 0),
    source: 'builtin',
    create,
  };
}

const COASTAL_BREEZE = createCoastalBreezeCourse();
const CLUBHOUSE = createClubhouseCourse();

const jsonCourseMetas: BuiltinCourseMeta[] = [];
const seenIds = new Set<string>([COASTAL_BREEZE.id, CLUBHOUSE.id]);
for (const course of GENERATED_JSON_COURSES) {
  if (seenIds.has(course.id)) continue;
  seenIds.add(course.id);
  jsonCourseMetas.push(makeMeta(course, () => cloneCourseDefinition(course)));
}

export const BUILTIN_COURSES: readonly BuiltinCourseMeta[] = [
  makeMeta(COASTAL_BREEZE, createCoastalBreezeCourse),
  ...jsonCourseMetas,
  makeMeta(CLUBHOUSE, createClubhouseCourse),
];

export function getBuiltinCourseById(id: string): CourseDefinition | null {
  const entry = BUILTIN_COURSES.find((c) => c.id === id);
  return entry ? entry.create() : null;
}
