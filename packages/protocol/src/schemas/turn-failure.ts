import * as z from 'zod'
import { TURN_FAILURE_CODES, type TurnFailure } from '../types/turn-failure'

const TurnFailureCodeSchema = z.enum(TURN_FAILURE_CODES)

const TurnFailureSchema = z.object({
  code: TurnFailureCodeSchema,
  message: z.string()
}) satisfies z.ZodType<TurnFailure>

export { TurnFailureCodeSchema, TurnFailureSchema }
