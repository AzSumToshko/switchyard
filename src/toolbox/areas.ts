// Every part of the toolbox beyond the browser and the small tools in tools.ts. Each area keeps its
// tools, services and app routes in src/toolbox/<area>/; this list is the only place they meet.
import type { ToolArea } from "./tooldef";
import { area as desktop } from "./desktop/index";
import { area as terminal } from "./terminal/index";
import { area as system } from "./system/index";
import { area as docker } from "./docker/index";
import { area as git } from "./git/index";
import { area as blender } from "./blender/index";
import { area as secrets } from "./secrets/index";
import { area as extras } from "./extras/index";
import { area as memory } from "./memory/index";

export const AREAS: ToolArea[] = [desktop, terminal, system, docker, git, blender, secrets, extras, memory];
