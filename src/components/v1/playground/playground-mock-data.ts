export const key = "gridq:v1:playground:v1";
export const samples = [
  ["SK", "SkinLab Serum Reel", "TikTok", "Mint", "004"],
  ["KM", "Koto Matcha Launch", "IG + YT", "Nack", "005"],
  ["NC", "Nara Coffee Vlog", "YouTube", "Beam", "007"],
  ["SS", "Solis Sunscreen Post", "Instagram", "Nan", "008"],
];

export type Deal = {
  stage: number;
  waiting: boolean;
  followed: boolean;
  amounts: number[];
  paid: boolean[];
};

export function initial() {
  const deals: Deal[] = [[10000,8500],[12000,12000],[8500,9500],[6000,6000]]
    .map((values,i)=>({
      stage:3-i, waiting:i===0, followed:false,
      amounts:values.map(v=>v*100), paid:[i!==3,false],
    }));
  return {deals, role:1, day:-1, tab:2};
}

export type Hub = ReturnType<typeof initial>;
export const remaining = (d:Deal) =>
  d.amounts.reduce((sum,n,i)=>sum+(d.paid[i]?0:n),0);

export function restore(raw: string | null, scope: string): Hub {
  const start = initial();
  if (!raw) return start;
  const parsed = JSON.parse(raw);
  if (parsed.scope !== scope) return start;
  const s: Hub = parsed.state;
  if (![0,1,2].includes(s.role) || ![0,1,2].includes(s.tab) ||
      ![-1,0,1,2,3].includes(s.day) || !Array.isArray(s.deals) ||
      s.deals.length!==4 || !s.deals.every(d =>
        Number.isInteger(d.stage) && d.stage>=0 && d.stage<=5 &&
        typeof d.waiting==="boolean" && typeof d.followed==="boolean" &&
        Array.isArray(d.paid) && d.paid.length===2 &&
        d.paid.every(v=>typeof v==="boolean"))) throw Error("Invalid sample");
  return {...s,deals:s.deals.map((d,i)=>({...d,amounts:start.deals[i].amounts}))};
}

export function cents(value:string) {
  if (!/^\d{1,9}([.,]\d{1,2})?$/.test(value)) return null;
  const [whole, part=""] = value.split(/[.,]/);
  return BigInt(whole+part.padEnd(2,"0"));
}

export function calculate(value:string, rate:string, net:boolean, vat:number) {
  const amount = cents(value);
  const bps = cents(rate);
  if (amount===null || bps===null || bps>BigInt(1500)) return null;
  const scale = BigInt(10000);
  const round = (n:bigint,d=scale)=>(n+d/BigInt(2))/d;
  const inclusive = !net && vat===2;
  const base = net ? round(amount*scale,scale-bps)
    : inclusive ? round(amount*scale,scale+BigInt(700)) : amount;
  const tax = inclusive ? amount-base : vat ? round(base*BigInt(700)) : BigInt(0);
  const held = round(base*bps);
  const transfer = base+tax-held;
  return {base,tax,held,transfer,delta:net?base-held-amount:BigInt(0)};
}
