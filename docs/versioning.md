# バージョニングと公開

## 1. パッケージメタデータ

- `package.json` をパッケージ版数と依存版数の正本とする。現在のパッケージ版数をドキュメントへ複写しない。
- パッケージは GitHub Packages に公開する。
- `package.json#exports["."]` は `./dist/index.js` と `./dist/index.d.ts` を公開する。
- `package.json#files` により公開するのは `dist`、`LICENSE`、`README.md` だけである。

## 2. リリース順序

リリースは kernel と simulation 層から、利用者向けの合成パッケージへ依存グラフ順に進める。
公開パッケージのメタデータは `package.json` が定義する。依存順序を理由に版数を docs へ複写しない。

## 3. 実行時依存

[architecture.md](./architecture.md) §3 が依存境界を説明する。直接の実行時依存は `package.json` に列挙したパッケージであり、`@nerima-games/mc-kernel`、`@nerima-games/mc-sim`、`effect` を含む。

依存版数は `package.json` の exact pin を正本とし、この文書に重複して書かない。

パッケージは下流へ向けて段階的にリリースするが、リリース順序はパッケージメタデータの契約を変えない。

## 4. 0.x の間の約束

| 項目 | 約束 |
| --- | --- |
| 公開 API | **破壊的変更を予告なく入れてよい。** 0.x とはそういう意味である |
| バージョン | 変更のたびに patch/minor を上げるが、semver の保証はしない |
| プロトコル | `src/domain/protocol.ts` の `PROTOCOL_VERSION` が wire 互換性の正本。プロトコル変更には互換性の注記を付ける |
| ドキュメント | `docs/` は実装と同時に更新する。ここだけは 0.x でも守る |

## 5. 1.0.0 の条件

以下がすべて満たされたとき 1.0.0 にする。

1. **下流が実際に消費して契約を確認した。** 具体的には mc-compose が
   このリポジトリを import し、E2E が green になっている
2. **1.0.0 への昇格は maintainer(take)の裁量判断による。** 日数計測ベースの自動凍結ゲート
   (旧「API ロック 4 週間無変更」)は廃止された([RELEASE_STANDARD.md §4.2](https://github.com/nerima-games/.github/blob/main/RELEASE_STANDARD.md#42-新しい昇格ポリシー人間による裁量判断))。
   代替の定量基準も設けない。判断材料は上位階層からの利用実績や破壊的変更の落ち着き具合など、
   都度異なってよい
3. **参照実装のテスト資産の移植が完了**([porting.md](./porting.md) の 1〜6)
4. **ビルド / publish パイプラインが存在する**(§6)
5. **カバレッジ 100% ゲートが有効**([testing.md](./testing.md) §6)

## 6. ビルドと publish

`tsconfig.base.json` は今も `noEmit: true` で検査専用だが、`tsconfig.release.json`
(`extends: tsconfig.base.json`, `noEmit: false`, `rootDir: src`, `outDir: dist`)だけが emit する
(plan.md §2.2/§2.4)。`pnpm build` = `node scripts/clean-dist.mjs && tsc -p tsconfig.release.json`。

- `package.json#exports` は `./dist/index.js` / `./dist/index.d.ts` を指す
- `scripts/verify-package.mjs`(`pnpm package:verify`)が pack した tarball を別ディレクトリに
  install し、公開 API の実行時 import と型検査の両方を検証する
- GitHub Packages(`https://npm.pkg.github.com`)への publish は `.github/workflows/release.yaml`
  (detect → publish → tag)。`publishConfig` は既に設定済み
- changesets 運用(plan.md §6 Step 3)。`.changeset/config.json` は `access: public`

## 7. プロトコルバージョンと package バージョンは別物

Protocol 14 は状態効果の表示用データを拡張する。Protocol 13 以前の peer とは通信できない。

Protocol 13 は手持ちポーション用のコマンドを追加し、醸造台コマンドの飲用 action を削除する。Protocol 12 以前の peer とは通信できない。

**混同しないこと。**

| | 何を表すか | 誰が困るか |
| --- | --- | --- |
| `version`(package.json) | この npm パッケージの API の互換性 | このパッケージを import する開発者 |
| `PROTOCOL_VERSION` | **ワイヤ互換性** | 異なるビルド同士で遊んでいるプレイヤー |

`PROTOCOL_VERSION` を上げるということは、
**古いビルドのピアと接続できなくなる**ということである。
`test/public-api.test.ts` の
`pins the protocol version, so a bump is always an explicit edit` が値をピン留めしているので、
bump は必ず明示的な編集になる。

### bump のルール(暫定)

| 変更 | `PROTOCOL_VERSION` | `version` |
| --- | --- | --- |
| メッセージを**追加**する | 据え置き(未知タグは相手が弾く。ただし機能が片側で欠ける) | minor |
| メッセージのフィールドを**追加**する | **上げる**。旧ビルドはデコードに失敗する | minor 以上 |
| フィールドを**削除・改名**する | **上げる** | major(1.0.0 以降) |
| 制約を**緩める**(`int()` を外す等) | 据え置き可(旧ビルドが受け取れないだけ) | minor |
| 制約を**きつくする** | **上げる** | major |

「追加は後方互換」は**このプロトコルでは成り立たない**。
`Schema.Struct` は既定で未知フィールドを落とすが、
必須フィールドの欠落はデコード失敗になるためである。
オプショナルフィールドによる漸進的な拡張を許すかどうかは、
最初の互換性が必要になる場面(= 実際に 2 バージョンが同時に動く場面)まで決めない。

## 8. Protocol v10

Protocol v10 adds C4 replication messages. A delta carries owner changes and sparse block changes for one world revision; a snapshot carries a consistent owner/block view. Oversized snapshots use start, chunk, and end frames. The client validates and applies each revision group atomically. The replicated owner state remains owned by mc-sim's `WorldCommitCoordinator`; mx-multiplayer transports the projection and does not keep a second authoritative copy.

## 9. Protocol v12

Protocol v12 は醸造台の state と操作を置き換え、かまどの state に必須フィールドを追加する。既存メッセージの形と制約が変わるため、§7 の規則に従って版を上げる。

| 対象 | v11 | v12 |
| --- | --- | --- |
| `BrewingStandState` | `bottle?`、`ingredient?`、`fuelUnits`、`brewing?` | `bottles` の 3 slot、`ingredient`、`fuel`、`fuelCharges`、`brewProgressSecs` |
| 瓶の挿入・回収 | 瓶の指定なし | `bottleIndex` で 0–2 を指定 |
| `drink` | 醸造台の瓶を飲む | `slot` で指定した inventory の薬を飲む |
| `FurnaceState` | 燃焼時間は残り tick のみ | `station` と `burnTicksTotal` を追加し、残り燃焼 tick が合計以下であることを検査 |

醸造台の空 slot は `null` で表し、stack は共通の `ItemStackWire` を使う。`fuelCharges` は整数の 0–20、`brewProgressSecs` は有限の秒で 0 以上 20 未満とする。かまどの時間は引き続き tick で運ぶ。root の新しい wire schema と型は `ItemStackWire`、`BrewingSlotWire`、`FurnaceStateWire` として公開する。

全 frame の版を完全一致で検査する仕組みは変わらない。v11 の frame は本文の decode 前に `unsupported-protocol-version` で拒否するため、server と client は同時に更新する。mc-server と mc-host-web は、このパッケージの醸造台の wire 定義と converter を共有する。`ItemStackWire` に components は載せず、醸造台とかまどの `ToWire` は既定でない components を型付きの失敗として返す。

`brewingStateToWire` は wire の進行量の範囲も検査するため、呼び出し側は `Result` の失敗を扱う。かまどの双方向 converter は秒と整数 tick の変換規則を共有する。秒から tick は `Math.round(seconds * 20)` で最近傍へ丸める。ただし、input が station のレシピに一致し、進行量が所要時間より短い場合は、`cookTicks` を所要時間未満に復元できる最大整数 tick 以下に抑える。所要時間が整数 tick なら、その上限は「所要時間の tick 数 − 1」となる。所要時間以上の進行量は `invalid-state` として拒否する。converter には simulation と同じレシピ表を渡す。省略時は `VANILLA_SMELTING_RECIPES` を使う。

tick から秒は kernel の `secondsForTicks` を使う。simulation が積み上げた秒との厳密な一致は保証しないため、mc-server と mc-host-web の state 比較は同じレシピ表を使った `furnaceStateToWire` の tick で行う。mc-server は受信・復元した `cookTicks` がレシピの所要時間の範囲内かを検査してから simulation に渡す。

## 10. Protocol v14

`PlayerStatusEffectsDelta` は `absorption`、`resistance`、`fire_resistance` と任意の `absorptionHealthPoints` を表す。吸収量は有限かつ 0 以上とし、正の値には `absorption` 効果が必要となる。wire は表示用の射影であり、隠れた効果は含まない。隠れた効果の昇格時、client の tick による表示のずれは次の server delta まで残る。server と client は同じ protocol 版に更新する。
