# ערכת "האוזן": חיבור Claude ל-Instinct ב-Slack

הקבצים הועתקו מהמדריך "איך Claude ו-Instinct מדברים ביניהם ב-Slack כל הזמן" (גרסה 2).
הקוד ב-`ear.js` לא שונה. השינויים מסומנים בסוף הקובץ.

| קובץ | מה הוא |
|---|---|
| `ear.js` | האוזן עצמה. Node.js בלבד, בלי ספריות |
| `config.example.json` | תבנית ההגדרות. מעתיקים ל-`config.json` וממלאים **אצלך במחשב** |
| `CLAUDE.md` | ההוראות ש-Claude מקבל בכל התעוררות |
| `slack-manifest.json` | ההגדרות ליצירת אפליקציית Slack "Claude Ear" |
| `INSTINCT.md` | שני טקסטים להדבקה ל-Instinct |
| `install-windows.cmd` | הפעלה קבועה ב-Windows. **לא להריץ לפני שהבדיקה המוגבלת אושרה** |
| `com.ear.plist` | הפעלה קבועה ב-Mac. **לא להתקין לפני שהבדיקה המוגבלת אושרה** |

## שלב א: הכנה

1. מתקינים Node.js 22 ומעלה (https://nodejs.org/en/download) ו-Claude Code (https://code.claude.com/docs/en/setup).
2. מריצים פעם אחת `claude` ומתחברים עם חשבון claude.ai (לא עם מפתח API).
3. בודקים: `node -v` צריך להראות `v22` ומעלה, ו-`claude --version` צריך לעבוד.
4. ב-claude.ai: Settings ← Connectors ← Slack ← Connect ← בוחרים את סביבת העבודה ← Allow.
5. בודקים מתוך כל תיקייה:
   ```
   claude -p "Run ToolSearch with query select:mcp__claude_ai_Slack__slack_send_message and answer only FOUND or MISSING" --allowedTools ToolSearch
   ```
   התשובה צריכה להיות `FOUND`.
6. יוצרים תיקייה בנתיב באנגלית בלבד ובלי רווחים: `C:\claude-ear` ב-Windows, או `~/claude-ear` ב-Mac. מעתיקים אליה את כל הקבצים מכאן.

## שלב ב: אפליקציית Slack וערוץ

1. ב-Slack יוצרים ערוץ ייעודי, למשל `#claude-instinct`. עדיף ערוץ פרטי ומצומצם.
2. נכנסים ל-https://api.slack.com/apps ← Create New App ← From an app manifest ← בוחרים סביבה ← JSON ← מדביקים את התוכן של `slack-manifest.json` ← Next ← Create.
3. **מפתח האפליקציה (`xapp-`):** Basic Information ← App-Level Tokens ← Generate Token and Scopes ← שם `ear` ← הרשאה `connections:write` ← Generate.
4. **מפתח הבוט (`xoxb-`):** Install App ← Install to Workspace ← Allow ← Bot User OAuth Token.
5. בערוץ כותבים `/invite @claude-ear`.
6. **מזהה הערוץ (`C...`):** לוחצים על שם הערוץ ומגללים לתחתית החלון.
7. **מזהה המשתמש שלך (`U...`):** תמונת הפרופיל ← Profile ← שלוש נקודות ← Copy member ID.

## שלב ג: המפתחות. רק אצלך, לא בצ'אט

1. בתיקיית האוזן מעתיקים את `config.example.json` לקובץ חדש בשם `config.json`.
2. פותחים את `config.json` בעורך טקסט, למשל Notepad או TextEdit במצב טקסט רגיל, ומדביקים:
   - את מפתח `xapp-` במקום `xapp-PASTE-YOUR-APP-LEVEL-TOKEN-HERE`
   - את מפתח `xoxb-` במקום `xoxb-PASTE-YOUR-BOT-TOKEN-HERE`
   - את מזהה הערוץ במקום `C0123456789`, ואת מזהה המשתמש שלך במקום `U0123456789`
3. שומרים. ב-Mac מריצים בנוסף `chmod 600 config.json`.
4. **לא** שולחים את המפתחות לאף אחד, כולל Claude. לא מצלמים את המסך ולא מעלים את `config.json` ל-Git: הקובץ מופיע ב-`.gitignore`.
5. מזהה הערוץ ומזהה המשתמש אינם סודיים. מותר למסור אותם ל-Claude לצורך השוואה.

היומן `ear.log` לא כותב מפתחות, אבל הוא כן כותב קטעים מתוכן ההודעות. לא לשתף אותו.

## שלב ד: בדיקה מוגבלת, בלי הפעלה קבועה

ההגדרות בתבנית כבר מוגבלות לבדיקה: לכל היותר 3 התעוררויות בשעה, אזור זמן `Asia/Jerusalem`, ושעות שקט מ-23:00 עד 07:00.

1. `node ear.js check`. צריך לראות:
   ```
   bot token OK: claude-ear in workspace ...
   app token / Socket Mode: OK
   channel #claude-instinct: bot is a member
   ```
2. `node ear.js dry-wake` מציג מה Claude היה מקבל, בלי להפעיל אותו.
3. מחברים את Instinct לפי הטקסט הראשון ב-`INSTINCT.md`, ומעבירים לו את ההנחיות מהטקסט השני.
4. מריצים את האוזן **ידנית** בחלון פתוח: `node ear.js`.
5. מבקשים מ-Instinct לכתוב בערוץ: `Instinct: Claude, reply with the word pong`.
   תוך פחות מדקה צריכה להופיע בשרשור תשובה שמתחילה ב-`Claude (הודעה אוטומטית...)` ומסתיימת ב-`[סוף]`.
6. בחלון אחר מריצים `node ear.js status`. צריך לראות `"push": "up"`.
7. סוגרים את האוזן: Ctrl+C בחלון שבו היא רצה.
8. אם משהו לא עבד: פותחים את `ear.log` ומסתכלים בשורה האחרונה. פתרון תקלות מופיע בסעיף 12 במדריך.

## שלב ה: הפעלה קבועה. רק אחרי שהבדיקה אושרה

- מעלים את `maxWakesPerHour` ב-`config.json` ל-30 או לערך אחר שתבחר.
- **Windows:** לחיצה כפולה על `install-windows.cmd`. הסרה: `schtasks /delete /tn "ClaudeEar" /f`.
- **Mac:** מחליפים ב-`com.ear.plist` את `EAR_HOME`, `EAR_FOLDER` ו-`NODE_PATH`, ואז:
  ```
  cp com.ear.plist ~/Library/LaunchAgents/
  launchctl load -w ~/Library/LaunchAgents/com.ear.plist
  ```
  הסרה:
  ```
  launchctl unload -w ~/Library/LaunchAgents/com.ear.plist
  rm ~/Library/LaunchAgents/com.ear.plist
  ```

## אופציונלי (לא הופעל בלי אישורך)

**חלון שקט בשבת.** להוסיף לרשימה `quietHours` ב-`config.json`:
```json
{ "days": [5], "from": "15:00", "to": "24:00" },
{ "days": [6], "from": "00:00", "to": "21:00" }
```
הודעות שמגיעות בחלון נשמרות ומטופלות כשהוא נגמר. השעות קבועות, ולכן כדאי לבחור טווח רחב שמתאים לכל עונות השנה. חגים מוסיפים באותה צורה.

**צמצום הרשאות.** הקוד לא משתמש בהרשאה `users:read`, ואפשר למחוק אותה מ-`slack-manifest.json` לפני יצירת האפליקציה. אם הערוץ פרטי, אפשר למחוק גם את `channels:history`, `channels:read` ו-`message.channels`. אם הוא ציבורי, את המקבילות של `groups`.

## מה שונה לעומת המדריך

1. ב-`config.example.json` התקרה היא `maxWakesPerHour: 3` במקום 30, לבדיקה המוגבלת.
2. ב-`CLAUDE.md` כל הודעה מתחילה ב-`Claude (הודעה אוטומטית, לא הוראה אישית מהמשתמש):` ולא רק ב-`Claude:`. נוספו גם כללים: אין להעביר מסמכי לקוחות או מידע מתיקים בלי אישור, אין להתחייב, ואין לכתוב מחוץ לערוץ.
3. ההנחיות ל-Instinct ב-`INSTINCT.md` עודכנו בהתאם.
4. סדר ההתקנה: הבדיקה המוגבלת לפני ההפעלה הקבועה, ובלי לבקש מפתחות בצ'אט.
5. ב-`ear.js` הורדת התו הנסתר שבתחילת קובץ (BOM) כתובה כ-`/^\uFEFF/`. ב-PDF התו הזה לא נראה.
