import { Schema } from "effect";

/** Why the connector will not work as it is set up: a person has to decide. */
export class ConnectorRefusal extends Schema.TaggedError<
  ConnectorRefusal,
  { readonly brand: unique symbol }
>()("ConnectorRefusal", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

/** The space understood the request and said no. */
export class SpaceRefusal extends Schema.TaggedError<
  SpaceRefusal,
  { readonly brand: unique symbol }
>()("SpaceRefusal", {
  status: Schema.Finite,
  code: Schema.String,
  message: Schema.String,
}) {}

/** No usable answer: offline, a timeout, an outage. The same request later is safe. */
export class SpaceUnavailable extends Schema.TaggedError<
  SpaceUnavailable,
  { readonly brand: unique symbol }
>()("SpaceUnavailable", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}
