// @vitest-environment node
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { expect, test } from "vitest";
import schema from "../sdk/manifest.schema.json";

const validate = addFormats(new Ajv2020()).compile(schema);
const examples = import.meta.glob("../examples/mods/*/manifest.json", {
  eager: true,
  import: "default",
});

test.each(Object.entries(examples))("%s matches the SDK manifest schema", (_, manifest) => {
  expect(validate(manifest), JSON.stringify(validate.errors)).toBe(true);
});

test("API 2 schema allows scoped mail and secrets while API 1 rejects them", () => {
  const v2 = {
    id: "example.ai",
    name: "AI Assistant",
    version: "1.0.0",
    apiVersion: 2,
    entry: "main.js",
    permissions: {
      mail: ["read.current", "draft.create"],
      secrets: [
        {
          id: "openai",
          name: "OpenAI",
          header: "Authorization",
          prefix: "Bearer ",
          apiOrigins: ["https://api.openai.com"],
        },
      ],
    },
  };
  expect(validate(v2), JSON.stringify(validate.errors)).toBe(true);
  expect(validate({ ...v2, apiVersion: 1 })).toBe(false);
});
