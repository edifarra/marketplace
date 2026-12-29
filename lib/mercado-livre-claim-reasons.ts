// Official MLB reasons catalog, verified through the claim reasons API on 29/12/2026.
// Historical snapshots stored the leaf detail only. Keep the official parent label
// for existing cases without rescanning history or rewriting financial/case data.
const historicalTitles: Record<string, string> = {
  PDD9955: "Recebi menos produtos ou unidades do foi comprado",
  PDD9949: "O produto não funciona",
  PNR9617: "Quero trocar o produto",
  PDD9939: "A minha compra chegou em boas condições, mas eu não a quero mais",
  PNR9501: "Me arrependi da compra",
  PNR9618: "Preciso alterar dados de envio ou pagamento",
  PNR9632: "O prazo de entrega não me atende",
  PNR9620: "O prazo de entrega não me atende",
  CS9528: "Tive problemas com o envio",
  PDD9941: "É diferente do que eu pedi",
  PNR9560: "Não recebi o pacote",
  PNR9648: "Não quero mais continuar com esta compra",
  PDD9943: "É diferente do que eu pedi",
  PNR9605: "Encontrei um preço melhor",
  PDD9946: "O produto está danificado",
  CS9534: "O produto está indisponível",
  PNR9603: "Não quero mais continuar com esta compra",
  PDD9944: "É diferente do que eu pedi",
};
export function officialClaimTitle(row: Record<string, any>) {
  return row.reason_title || (Object.hasOwn(historicalTitles, row.reason_code) ? historicalTitles[row.reason_code] : "") || "";
}
