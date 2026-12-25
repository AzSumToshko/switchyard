// The parts of src/docker that answer questions of their own, each in its file with its routes.
import { routes as builds } from "./builds";
import { routes as registries } from "./credentials";
import { routes as images } from "./images";
import { routes as execs } from "./exec";
import { routes as files } from "./files";
import { routes as logs } from "./logs";
import { routes as stacks } from "./stacks";
import { routes as volumes } from "./volumes";
import { routes as networks } from "./networks";
import { routes as disk } from "./disk";
import { routes as briefs } from "./brief";
import type { Routes } from "./service";

/** Asked for when the service is made, not when this file is read: the parts and the service import each other, in whichever order the first of them is asked for. */
export const modules = (): Routes[] => [stacks, volumes, networks, disk, briefs, images, registries, builds, execs, files, logs];
