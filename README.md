# בורסת התורנויות · אלומות

מערכת מכרזים לחלוקת תורנויות, במטבע "שיבולים". האפיון המלא נמצא במסמך "שוק התורנויות – אפיון מערכת".

## ממה זה בנוי

| חלק | איפה | מה |
| --- | --- | --- |
| אתר | `src/web` | React + Tailwind, עברית מימין לשמאל, מותאם לטלפון |
| שרת | `src/worker` | Cloudflare Worker: כל הלוגיקה, ההרשאות וסגירת המכרזים |
| חוקי המכרז | `src/worker/engine.ts` | הזוכה, שוויון, חלוקת התשלום, שיבוץ כפוי, מחיר ייחוס. בלי גישה למסד, עם בדיקות |
| מסד נתונים | `src/worker/schema.ts` | Cloudflare D1. הטבלאות נוצרות לבד בהפעלה הראשונה |
| התחברות | Firebase Authentication | Google או אימייל וסיסמה |
| בדיקות | `test/` | חוקי המכרז, ותרחישים מלאים מול מסד מקומי |

הכול רץ על התוכניות החינמיות של Cloudflare ו-Firebase.

## הקמה (פעם אחת)

### 1. Firebase

1. ב-[console.firebase.google.com](https://console.firebase.google.com) יוצרים פרויקט.
2. **Authentication → Sign-in method**: מפעילים **Email/Password** ו-**Google**.
3. הערכים של הפרויקט (`apiKey`, `authDomain`, `projectId`) וכתובת המנהל הראשון (`ADMIN_EMAILS`) כבר נמצאים ב-`wrangler.jsonc` תחת `vars`.

### 2. Cloudflare

1. ב-[dash.cloudflare.com](https://dash.cloudflare.com): **Workers & Pages → Create → Import a repository** ובוחרים את המאגר הזה.
2. שם ה-Worker חייב להיות `alumot-duty-market`, כמו ב-`wrangler.jsonc`.
3. Build command: `npm run build`. Deploy command: `npx wrangler deploy` (ברירת המחדל).
4. הפריסה הראשונה יוצרת את מסד הנתונים ומשימה מתוזמנת שסוגרת מכרזים כל 5 דקות.

### 3. חיבור בין השניים

כתובת האתר תהיה בערך `https://alumot-duty-market.<שם-החשבון>.workers.dev`. מוסיפים אותה ב-Firebase:
**Authentication → Settings → Authorized domains**.

### 4. כניסה ראשונה

נכנסים עם הכתובת שב-`ADMIN_EMAILS` וממלאים את טופס ההצטרפות. המנהל הראשון מאושר אוטומטית. במסך **הגדרות** קובעים מחיר פתיחה לכל סוג תורנות, ואז אפשר לשלוח לכולם את הקישור.

מכאן כל `git push` למאגר מעלה גרסה חדשה לבד.

### 5. התראות במייל

האתר שולח מייל לכל מי שבפוטנציאל כשמכרז נפתח, נסגר, מתבטל או שתוצאתו מבוטלת, וגם את מייל אימות הכתובת בהרשמה. השליחה עוברת דרך חשבון Gmail, בחינם, עד 500 נמענים ביום.

1. חשבון Gmail ששולח (עדיף חשבון נפרד לאתר): מפעילים בו **אימות דו-שלבי**, ואז ב-[myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords) יוצרים **סיסמת אפליקציה**.
2. ב-Cloudflare: **Workers & Pages → alumot-duty-market → Settings → Variables and Secrets → Add**, ומוסיפים שני משתנים מסוג **Secret**:
   - `SMTP_USER`: כתובת ה-Gmail.
   - `SMTP_PASSWORD`: סיסמת האפליקציה.
3. **Deploy**, ואז במסך **הגדרות** באתר לוחצים "שליחת מייל בדיקה אליי".

### 6. מיילי האימות ואיפוס הסיסמה

**אימות כתובת:** כשסעיף 5 מוגדר, האתר שולח את קישור האימות בעצמו, מכתובת ה-Gmail שלו (`src/worker/verify.ts`), ופתיחת הקישור מסמנת את הכתובת כמאומתת אצלנו. מייל האימות של Firebase מגיע מכתובת `firebaseapp.com` ולא תמיד הגיע. עכשיו הוא נשלח רק כגיבוי: כשהאתר לא יכול לשלוח, או אחרי 100 מיילי אימות ביום. בין שליחה לשליחה יש דקה, ולכל כתובת עד 6 ביום. כתובת Gmail יכולה גם פשוט להיכנס עם Google, בלי אימות.

**איפוס סיסמה** עדיין נשלח מ-Firebase. אפשר לקבוע את השם, השולח, הנושא והקישור:

1. **Project settings → General → Public-facing name**: `בורסת התורנויות · אלומות` (מופיע בגוף המייל).
2. **Authentication → Templates**: שפת התבניות עברית. ב-**Email address verification** וב-**Password reset**: Sender name `בורסת התורנויות · אלומות` ונושא בעברית.
3. באותו מסך, **Customize action URL**: `https://alumot-duty-market.amosy3.workers.dev/auth/action`. הקישורים במיילים נפתחים אז בעמוד של האתר (`src/web/pages/EmailAction.tsx`) במקום בעמוד של Firebase.

בלי שני הסודות של סעיף 5 האתר עובד כרגיל, רק בלי מיילים. כל משתמש יכול לכבות את המיילים שלו בפרופיל. שרת אחר במקום Gmail: `SMTP_HOST` ו-`SMTP_PORT` (ברירת המחדל `smtp.gmail.com` ו-465, עם TLS).

### 7. בדיקת מערכת

האתר בודק בעצמו, פעם ביום, את ההגדרות שמשתמש חדש תלוי בהן ושאינן בקוד: כתובת האתר מאושרת ב-Firebase, כניסה עם Google מופעלת, הרשמה עם אימייל וסיסמה עובדת מקצה לקצה (חשבון בדיקה זמני ב-Firebase, על `example.com`, שנמחק מיד), ההתחברות ל-Gmail, והמשימה של כל 5 דקות (`src/worker/health.ts`).

- התוצאה מופיעה במסך **הגדרות**, עם כפתור לבדיקה מיידית.
- כשבדיקה נכשלת, או חוזרת לעבוד, נשלח מייל למנהלים. כל עוד היא נכשלת, נשלחת תזכורת פעם ביום.
- בדיקה נכשלת רק על תשובה ברורה. כש-Firebase לא עונה, או עונה משהו לא צפוי, היא מסומנת "דולג", בלי מייל.
- `GET /api/health` מחזיר את התוצאה האחרונה, ומריץ שוב אם עברו 10 דקות. כך אפשר לבדוק את האתר מבחוץ, בלי להתחבר.

## פיתוח מקומי

```bash
npm install
cp .dev.vars.example .dev.vars   # כניסה מקומית עם אימייל בלבד, בלי Firebase
npm run dev                      # http://localhost:8787
npm test                         # כל הבדיקות
npm run typecheck
```

`DEV_AUTH` עובד רק על localhost, ואסור להגדיר אותו בשרת האמיתי.

## גיבוי ונתונים

- D1 שומר שחזור לכל נקודה ב-7 הימים האחרונים: `npx wrangler d1 time-travel restore alumot-duty-market --timestamp=...`
- ייצוא של יומן התנועות והמשתמשים ל-CSV: במסכי **אנליטיקה** ו**משתמשים**.
- כל יתרה היא סכום התנועות שלה בטבלה `ledger`, ואין דרך לשנות יתרה בלי רישום.
