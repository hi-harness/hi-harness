import { forceCollide, forceSimulation, forceX, forceY, type SimulationNodeDatum } from 'd3-force';
import type { GraphPoint } from './memory-graph-layout.js';

interface DragNode {
  id: string;
  origin: GraphPoint;
  radius: number;
  weight: number;
}

interface MovingNode extends DragNode, SimulationNodeDatum {
  target: GraphPoint;
}

/** The pointer owns the pin. Only its visible nearby nodes participate in the springs. */
export function createGraphDragMotion(pin: DragNode, neighbors: readonly DragNode[]) {
  const moving = neighbors.map<MovingNode>((node) => ({
    ...node,
    ...node.origin,
    target: node.origin,
  }));
  const anchor: MovingNode = { ...pin, ...pin.origin, target: pin.origin };
  const horizontal = forceX<MovingNode>((node) => node.target.x).strength(0.17);
  const vertical = forceY<MovingNode>((node) => node.target.y).strength(0.17);
  const simulation = forceSimulation([anchor, ...moving])
    .stop()
    .alphaDecay(0)
    .velocityDecay(0.46)
    .force('horizontal', horizontal)
    .force('vertical', vertical)
    .force('collision', forceCollide<MovingNode>((node) => node.radius + 2).strength(0.55));
  let budget = 0;

  return {
    follow(point: GraphPoint) {
      anchor.x = anchor.fx = point.x;
      anchor.y = anchor.fy = point.y;
      const dx = point.x - pin.origin.x;
      const dy = point.y - pin.origin.y;
      const limit = Math.min(1, 240 / Math.max(1, Math.hypot(dx, dy)));
      for (const node of moving)
        node.target = {
          x: node.origin.x + dx * limit * node.weight,
          y: node.origin.y + dy * limit * node.weight,
        };
      horizontal.x((node) => node.target.x);
      vertical.y((node) => node.target.y);
      budget = 28;
    },
    tick() {
      simulation.tick();
      budget--;
      const points: Record<string, GraphPoint> = {};
      let active = false;
      for (const node of moving) {
        const dx = node.x! - node.origin.x;
        const dy = node.y! - node.origin.y;
        const limit = Math.min(1, (240 * node.weight + 12) / Math.max(1, Math.hypot(dx, dy)));
        node.x = node.origin.x + dx * limit;
        node.y = node.origin.y + dy * limit;
        points[node.id] = { x: node.x, y: node.y };
        active ||= Math.hypot(node.vx!, node.vy!) > 0.08;
      }
      return { points, active: active && budget > 0 };
    },
  };
}
