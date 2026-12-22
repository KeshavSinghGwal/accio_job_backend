/** Money is stored in integer paise; rupees only exist at the API boundary. */
export function paiseToRupees(paise: number): number {
  return Math.round(paise) / 100;
}

export function rupeesToPaise(rupees: number): number {
  return Math.round(rupees * 100);
}

export function formatInr(paise: number): string {
  return `₹${(paise / 100).toFixed(2)}`;
}
