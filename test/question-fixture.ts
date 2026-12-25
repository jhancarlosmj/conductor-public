// The question the agent asks in every suite that needs one.
import type { Question } from '../src/question.ts';

export const QUESTION: Question = {
  question: '¿Guardo el saludo en inglés o en español?',
  options: ['En inglés', 'En español'],
  recommendation: 'En español, como el resto del sitio.',
};
