#!/usr/bin/env -S bun --no-env-file
import { runNativeScience } from "../src/cli/native-science.ts";

process.exitCode = await runNativeScience(process.argv.slice(2), process.env);
