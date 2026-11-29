import { z } from "zod";
import { idSchema } from "./common.js";

/** The "A service cannot depend on itself" check needs req.params.serviceId, so it stays in the controller. */
export const createDependencySchema = z.object({ dependsOnServiceId: idSchema });

export type CreateDependencyInput = z.infer<typeof createDependencySchema>;
