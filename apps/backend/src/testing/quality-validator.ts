import type {
  JsonSchemaType,
  JsonSchemaValidator,
  jsonSchemaValidator,
} from "@modelcontextprotocol/client";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";

const compiler = new AjvJsonSchemaValidator();
const compiled = new Map<string, JsonSchemaValidator<unknown>>();

/**
 * The SDK's own validator, holding each compiled schema for the life of the process. An MCP
 * client compiles the output schema of every tool again after each listing, at its next call,
 * 0.3 to 0.4 s of CPU for this product, and a quality world lists them once per actor and per check. The text
 * of the schema is the key, so a schema that differs in anything is compiled for itself.
 */
export const qualityValidator: jsonSchemaValidator = {
  getValidator<T>(schema: JsonSchemaType) {
    const key = JSON.stringify(schema);
    const validate = compiled.get(key) ?? compiler.getValidator<unknown>(schema);
    compiled.set(key, validate);
    return validate as JsonSchemaValidator<T>;
  },
};
