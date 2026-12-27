import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "dist-release/**",
      "node_modules/**",
      "coverage/**",
      "plugins/starfire-media-finder/scripts/mcp-server.mjs",
      "plugins/starfire-media-finder/scripts/secrets-cli.mjs",
      "plugins/starfire-media-finder/scripts/pansou-cli.mjs"
    ]
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: [
      "src/**/*.ts",
      "tests/**/*.ts",
      "scripts/**/*.mjs",
      "kits/evidence-dev-kit/scripts/**/*.mjs",
      "plugins/starfire-media-finder/scripts/**/*.mjs"
    ],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        ...globals.node
      }
    },
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      "@typescript-eslint/explicit-function-return-type": "off",
      "@typescript-eslint/no-explicit-any": "warn"
    }
  }
);
