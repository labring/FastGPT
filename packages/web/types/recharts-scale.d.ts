declare module 'recharts-scale' {
  export function getNiceTickValues(
    domain: [number, number],
    tickCount?: number,
    allowDecimals?: boolean
  ): number[];
}
