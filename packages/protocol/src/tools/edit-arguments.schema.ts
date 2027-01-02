import * as z from 'zod'
import type { SingleEditHunk } from './edit-arguments'

const editHunkFields = {
  old_string: z
    .string()
    .min(1)
    .describe(
      'Exact text to replace, including whitespace. Must match uniquely unless replace_all is true.'
    ),
  new_string: z
    .string()
    .describe(
      'Replacement text, different from old_string. Use an empty string to delete the matched text.'
    ),
  replace_all: z
    .boolean()
    .optional()
    .describe('Replace every occurrence of old_string. Defaults to false.')
}

const SingleEditHunkSchema = z.strictObject(editHunkFields) satisfies z.ZodType<SingleEditHunk>

export { editHunkFields, SingleEditHunkSchema }
