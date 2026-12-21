# TorBox Biblioteca

Addon Stremio/Nuvio/Arvio que mostra a tua biblioteca TorBox (torrents e
downloads web) em dois catalogos, Filmes e Series, e reproduz cada ficheiro
diretamente, sem procurares ficheiros a mao.

## Como funciona

- Le `GET /v1/api/torrents/mylist` e `GET /v1/api/webdl/mylist` da API TorBox.
- Cada ficheiro de video vira um item do catalogo (episodios `SxxExx` vao
  para Series, o resto para Filmes).
- Ao reproduzir, chama `requestdl` no servidor e devolve o link CDN
  temporario (cerca de 3 horas). A chave nunca chega ao telemovel.

## Configuracao

Variavel de ambiente obrigatoria, so no painel do alojamento (Render >
Environment), nunca no chat nem em ficheiros:

- `TORBOX_API_KEY` - chave API da conta TorBox (torbox.app > Settings > API).

Sem a chave o addon arranca na mesma e os catalogos abrem vazios.

## So os metidos a mao

O TorBox nao regista quem adicionou cada torrent (o painel e addons como
Torrentio/Comet usam a mesma chamada), por isso os manuais marcam-se no
painel do TorBox com a etiqueta `manual` (ou AirLock). Por defeito o addon
so mostra esses; os adicionados automaticamente pelos addons ficam de fora.

- `TORBOX_TAG` - nome da etiqueta (defeito `manual`).
- `TORBOX_FILTER=since` + `TORBOX_SINCE=<data ISO>` - alternativa: so itens
  adicionados depois dessa data (os automaticos depois dela tambem entram).
- `TORBOX_FILTER=all` - mostra tudo, sem filtro.

## Deploy (Render)

New > Blueprint > escolher este repositorio > colar `TORBOX_API_KEY` >
Deploy. Depois instalar no Nuvio/Arvio com o manifest:
`https://torbox-biblioteca.onrender.com/manifest.json`
