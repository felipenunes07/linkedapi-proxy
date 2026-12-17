// Importacao de arquivo como texto (`?raw`, do Vite/Vitest): o teste de docs
// le o codigo das rotas para achar os codigos de erro que elas devolvem.
declare module '*?raw' {
  const conteudo: string;
  export default conteudo;
}
