// The package carries no types of its own; these are the parts layout.ts uses.
declare module "d3-force-3d" {
  export interface SimNode { index?: number; x?: number; y?: number; z?: number; fx?: number | null; fy?: number | null; vx?: number; vy?: number; vz?: number }
  export interface SimLink<N extends SimNode> { source: string | N; target: string | N }
  export interface Force { (alpha: number): void }
  export interface Simulation<N extends SimNode> {
    force(name: string, force: Force | null): Simulation<N>;
    alpha(value: number): Simulation<N>;
    alphaDecay(value: number): Simulation<N>;
    stop(): Simulation<N>;
    tick(steps?: number): Simulation<N>;
  }
  export interface LinkForce<N extends SimNode, L extends SimLink<N>> extends Force {
    id(of: (node: N) => string): LinkForce<N, L>;
    distance(of: number | ((link: L) => number)): LinkForce<N, L>;
    strength(of: number | ((link: L) => number)): LinkForce<N, L>;
  }
  export interface AxisForce<N extends SimNode> extends Force { strength(of: number | ((node: N) => number)): AxisForce<N> }
  export interface ChargeForce extends Force { strength(of: number): ChargeForce; distanceMax(of: number): ChargeForce }
  export interface CollideForce extends Force { strength(of: number): CollideForce; iterations(of: number): CollideForce }
  export function forceSimulation<N extends SimNode>(nodes: N[], dimensions?: number): Simulation<N>;
  export function forceLink<N extends SimNode, L extends SimLink<N>>(links: L[]): LinkForce<N, L>;
  export function forceManyBody(): ChargeForce;
  export function forceCollide<N extends SimNode>(radius: number | ((node: N) => number)): CollideForce;
  export function forceX<N extends SimNode>(x?: number): AxisForce<N>;
  export function forceY<N extends SimNode>(y?: number): AxisForce<N>;
  export function forceZ<N extends SimNode>(z?: number): AxisForce<N>;
}
