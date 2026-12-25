# Infinity Pixel Storm: Monochrome Menace (IPS:MM)

Canvas製の縦スクロール・オート射撃シューティング。ブラウザでそのまま遊べます。

**Play:** https://iamthe000.github.io/IPSMM/

## 遊び方

- 移動: ドラッグ（相対ドラッグ）/ WASD・矢印キー / ゲームパッド
- 攻撃は自動。敵を倒してXPジェムを集めるとレベルアップし、3択のアップグレードを選べます
- 60秒ごとにボス戦。ボス戦はモノクロ化し、タイミングコア・レーザー・スパイラル弾・召喚・Quick Tap QTEが同時に走ります。HP50%以下でフェーズ2に入ります
- 敵を倒すとシャード（◆）が手に入ります。リロールとドクトリン購入に使います（スコアとは別通貨）
- 特定の組み合わせでビルドが進化します（例: REFLECT + PIERCING → MIRROR PIERCE）
- ゲームオーバー時、スキルを1つ犠牲にして1回だけ復活できます
- ハイスコア・最長生存・BGM/音量・画面演出の設定はブラウザに保存されます
- スタート画面にみんなの最高記録ランキング（Firebase）が表示されます。自分の最高記録を更新したときは、ニックネームを付けて送信できます

## 構成

- `index.html` / `src/script.js` / `src/style.css` — ゲーム本体
- `tutorial.html` / `credit.html` / `music.html` — チュートリアル・クレジット・サウンドルーム
- `sw.js` / `manifest.json` — PWA対応（音声はキャッシュ優先）
- BGMファイル（mp3/ogg/m4a/oga）

## ライセンス

[LICENSE](LICENSE) を参照してください。
