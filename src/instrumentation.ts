import type { Instrumentation } from "next";
import { crash } from "@/lib/alert";

/** Next calls this for every server error a route did not handle itself. */
export const onRequestError: Instrumentation.onRequestError = async (err, _request, context) => {
  await crash(err, context.routePath);
};
