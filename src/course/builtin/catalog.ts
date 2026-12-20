import type { CourseDefinition } from '../schema.ts';
import { createClubhouseCourse } from './clubhouse.ts';
import { createCoastalBreezeCourse } from './courses/coastal-breeze.ts';

export interface BuiltinCourseMeta {
  id: string;
  name: string;
  description: string;
  holeCount: number;
  totalPar: number;
  source: 'builtin';
  create: () => CourseDefinition;
}

const COASTAL_BREEZE = createCoastalBreezeCourse();
const CLUBHOUSE = createClubhouseCourse();

export const BUILTIN_COURSES: readonly BuiltinCourseMeta[] = [
  {
    id: COASTAL_BREEZE.id,
    name: COASTAL_BREEZE.name,
    description: COASTAL_BREEZE.description ?? '',
    holeCount: COASTAL_BREEZE.holes.length,
    totalPar: COASTAL_BREEZE.holes.reduce((sum, h) => sum + h.par, 0),
    source: 'builtin',
    create: createCoastalBreezeCourse,
  },
  {
    id: CLUBHOUSE.id,
    name: CLUBHOUSE.name,
    description: CLUBHOUSE.description ?? '',
    holeCount: CLUBHOUSE.holes.length,
    totalPar: CLUBHOUSE.holes.reduce((sum, h) => sum + h.par, 0),
    source: 'builtin',
    create: createClubhouseCourse,
  },
];

export function getBuiltinCourseById(id: string): CourseDefinition | null {
  const entry = BUILTIN_COURSES.find((c) => c.id === id);
  return entry ? entry.create() : null;
}
