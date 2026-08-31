import js from "@eslint/js";
import ts from "typescript-eslint";
import svelte from "eslint-plugin-svelte";
import svelteParser from "svelte-eslint-parser";
import globals from "globals";

export default ts.config(
  js.configs.recommended,
  ...ts.configs.strictTypeChecked,
  ...ts.configs.stylisticTypeChecked,
  ...svelte.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        extraFileExtensions: [".svelte"],
        tsconfigRootDir: import.meta.dirname,
      },
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/explicit-function-return-type": ["error", { allowExpressions: true }],
      "no-undef": "off",
      // SvelteKit type-safe routes via resolve() are not used in this project.
      "svelte/no-navigation-without-resolve": "off",
    },
  },
  {
    // Bundled into the Cloudflare Workers under workers/, which esbuild builds without
    // SvelteKit's resolver. Server-only code belongs in src/lib/server/.
    files: ["src/lib/analytics/**/*.ts", "src/lib/locale-tag.ts", "workers/**/*.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              // Bare prefixes only: the matcher is gitignore-style, so "$lib" already covers
              // every path under it.
              group: ["$lib", "$app", "$env", "$paraglide", "$service-worker"],
              // A type-only import is erased before the bundler sees it, so it cannot break a build.
              allowTypeImports: true,
              message:
                "This file is bundled into a Worker, which resolves no SvelteKit aliases. Import by relative path, or move the module under src/lib/server/.",
            },
          ],
        },
      ],
      // no-restricted-imports only visits static import/export declarations, so a dynamic
      // import of an alias would slip past it and fail at deploy instead. Both a string and a
      // template literal, since the specifier can be written either way.
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "ImportExpression > Literal.source[value=/^\\$(lib|app|env|paraglide|service-worker)($|\\/)/]",
          message:
            "This file is bundled into a Worker, which resolves no SvelteKit aliases. Import by relative path, or move the module under src/lib/server/.",
        },
        {
          selector:
            "ImportExpression > TemplateLiteral.source > TemplateElement:first-child[value.raw=/^\\$(lib|app|env|paraglide|service-worker)($|\\/)/]",
          message:
            "This file is bundled into a Worker, which resolves no SvelteKit aliases. Import by relative path, or move the module under src/lib/server/.",
        },
      ],
    },
  },
  {
    files: ["**/*.svelte", "**/*.svelte.ts"],
    languageOptions: {
      parser: svelteParser,
      parserOptions: {
        parser: ts.parser,
        projectService: true,
        extraFileExtensions: [".svelte"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Svelte components have many inline event handlers and reactive functions
      "@typescript-eslint/explicit-function-return-type": "off",
    },
  },
  {
    files: ["src/lib/components/ui/**/*.svelte"],
    rules: {
      // shadcn-svelte primitives use a navigation pattern the rule misreads.
      "svelte/no-navigation-without-resolve": "off",
      // Generated patterns from shadcn-svelte; would resurface on every component re-add.
      "@typescript-eslint/no-useless-default-assignment": "off",
      // $bindable() defaults type as any inside shadcn primitives; rewriting
      // them on every component re-add is not worth the lint signal.
      "@typescript-eslint/no-unsafe-assignment": "off",
      // shadcn primitives use `||` for fallback values; not worth rewriting.
      "@typescript-eslint/prefer-nullish-coalescing": "off",
      // The calendar's generated snippets thread bits-ui values typed as any
      // (month/year select items) and inline void handlers; same re-add rationale.
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-confusing-void-expression": "off",
      "@typescript-eslint/no-unnecessary-condition": "off",
    },
  },
  {
    files: ["*.config.{js,ts}", "*.config.*.{js,ts}"],
    languageOptions: {
      parserOptions: {
        projectService: false,
      },
    },
    extends: [ts.configs.disableTypeChecked],
  },
  {
    // Standalone workers have CF Workers globals and do not share the app's tsconfig project,
    // so the type-aware rules cannot run on them.
    files: ["workers/**/*.ts"],
    languageOptions: {
      parserOptions: {
        projectService: false,
      },
    },
    extends: [ts.configs.disableTypeChecked],
  },
  {
    ignores: [
      ".svelte-kit/",
      "build/",
      "node_modules/",
      ".vercel/",
      // Transient build artifacts the running dev server / wrangler create.
      ".wrangler/",
      "src/paraglide/",
      // shadcn-svelte's chart component is generated/vendored (re-added with -o);
      // its LayerChart-composed code trips many type-aware rules and would resurface
      // on every re-add. Treat like other generated code rather than rewrite it.
      "src/lib/components/ui/chart/",
      "tmp/",
      "scripts/",
    ],
  },
);
