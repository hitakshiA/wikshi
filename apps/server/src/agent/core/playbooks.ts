// How each Google API works, read by the agent only when it needs that app (the Skills pattern):
// method names, the shapes that matter, and the gotchas. Reads go through google_read, every change
// through google_write (which becomes a card the user approves). Params are the googleapis Node
// client's: path/query params at the top level, the JSON body under requestBody.

export const PLAYBOOKS: Record<string, string> = {
  gmail: `Gmail (service "gmail", always userId: "me")
Find: users.threads.list {userId, q, maxResults: 10} with Gmail search syntax. When the user names a subject, search subject:"..." and check the subject you found matches it exactly before acting on it (from:, to:, subject:, has:attachment, newer_than:7d, in:sent, is:unread, "exact words"). Then users.threads.get {userId, id, format: "full"} gives each message's headers, text and attachments (with attachmentId). format: "metadata" + metadataHeaders: ["From","Subject","Date"] is a quick look.
Read an attachment's text (PDF, Word, Excel): the read_attachment tool.
Labels: users.labels.list; users.labels.create {requestBody: {name}}. Change a thread: users.threads.modify {id, requestBody: {addLabelIds, removeLabelIds}}. Archive = remove "INBOX". Read = remove "UNREAD". Star = add "STARRED". Spam = add "SPAM", remove "INBOX". Trash: users.threads.trash {id}.
Send, reply, forward, draft: google_write with method users.messages.send (or users.drafts.create for "save as draft") and a "mail" object instead of params; the server builds the message:
  mail: {to: [..], cc?: [..], bcc?: [..], subject, body (plain text, the user's voice, signed with their sign-off),
         replyTo?: the message id being answered (threading, Re:, In-Reply-To are handled; keep everyone who should stay on it in to/cc),
         forward?: a message id (its text and attachments go along; body is the note above it),
         attach?: [{driveFileId} (Docs/Sheets/Slides go as PDF) | {messageId, attachmentId}]}
Not possible with this access: filters, vacation responder, delegates.`,

  calendar: `Calendar (service "calendar", calendarId "primary")
Find: events.list {calendarId, timeMin, timeMax (ISO), singleEvents: true, orderBy: "startTime", q?}. calendar_events (the synced copy) is faster for the next two weeks; find_free_time handles working hours and other time zones.
Create: events.insert {calendarId, sendUpdates: "all", conferenceDataVersion: 1, requestBody: {summary, description?, location?, start: {dateTime}, end: {dateTime}, attendees: [{email}], conferenceData: {createRequest: {requestId: "<any unique string>", conferenceSolutionKey: {type: "hangoutsMeet"}}}}}. Leave conferenceData out when nobody else is invited or they said no video.
Change: events.patch {calendarId, eventId, sendUpdates: "all", requestBody: {only the fields that change}}. attendees replaces the whole list: get the event, then send the full new list. Adding Meet to an existing event: conferenceDataVersion: 1 + conferenceData.createRequest.
Answer an invite: events.patch with attendees where your own entry (self: true) has responseStatus "accepted" | "declined" | "tentative" and comment for a note. Keep the other attendees as they are.
Cancel: only the organiser deletes (events.delete {calendarId, eventId, sendUpdates: "all"}); a guest declines instead.
Recurring: with singleEvents each occurrence has its own id (base_20261203T090000Z); changing that id changes one occurrence, changing the recurringEventId changes the series.
Focus time / out of office: eventType "focusTime" / "outOfOffice" work only on Workspace accounts; otherwise make a normal busy event (transparency "opaque") and decline the clashing invites.
Times: ISO 8601 with the user's UTC offset. Never book over another event without saying so.`,

  drive: `Drive (service "drive")
Find: files.list {q: "name contains 'pricing' and trashed = false", fields: "files(id,name,mimeType,modifiedTime,webViewLink,owners(emailAddress))", orderBy: "modifiedTime desc", pageSize: 10}. fullText contains 'x' searches inside files. search_drive does this with sensible defaults.
Read a file's text: read_file (Docs, Sheets, Slides, PDFs). What changed: what_changed.
Share: permissions.create {fileId, sendNotificationEmail: false, requestBody: {type: "user", role: "reader"|"commenter"|"writer", emailAddress}}. Anyone with the link: {type: "anyone", role: "reader"}.
Who can open it: permissions.list {fileId, fields: "permissions(id,type,role,emailAddress,displayName)"}. Remove someone: permissions.delete {fileId, permissionId}.
Copy: files.copy {fileId, requestBody: {name}}. Rename or move: files.update {fileId, addParents?, removeParents?, requestBody: {name?}}. New folder: files.create {requestBody: {name, mimeType: "application/vnd.google-apps.folder"}}.
New Google Doc with content: files.create {requestBody: {name, mimeType: "application/vnd.google-apps.document"}, media: {mimeType: "text/markdown", body: "# Title\\n..."}}.
Comments: comments.list {fileId, fields: "comments(id,content,author/displayName,resolved,quotedFileContent,replies(content,author/displayName))"}. Reply: replies.create {fileId, commentId, fields: "id", requestBody: {content}}; resolve with requestBody {content, action: "resolve"}.
Delete = files.update {fileId, requestBody: {trashed: true}}. Never delete permanently.`,

  docs: `Docs (service "docs")
Read with structure: documents.get {documentId} (body.content: paragraphs with startIndex/endIndex and paragraphStyle.namedStyleType). Plain text: read_file.
Edit: documents.batchUpdate {documentId, requestBody: {requests: [...]}}. Useful requests:
  replaceAllText {containsText: {text, matchCase: true}, replaceText}  (safest for "change X to Y")
  insertText {location: {index}, text} or {endOfSegmentLocation: {}, text}
  deleteContentRange {range: {startIndex, endIndex}}
  updateTextStyle {range, textStyle: {bold: true}, fields: "bold"}
  updateParagraphStyle {range, paragraphStyle: {namedStyleType: "HEADING_2"}, fields: "namedStyleType"}
  createParagraphBullets {range, bulletPreset: "BULLET_DISC_CIRCLE_SQUARE"}
Get the document first for exact indices; when several requests touch indices, order them from the end of the document backwards. "Add under the Decisions heading" = insert at the start index of the paragraph after that heading's section.
New doc: see drive (files.create with markdown).`,

  sheets: `Sheets (service "sheets")
Tabs: spreadsheets.get {spreadsheetId, fields: "sheets.properties(title,sheetId,gridProperties)"}. Cells: spreadsheets.values.get {spreadsheetId, range: "Pipeline!A1:H60"}. read_sheet does both.
Change cells: spreadsheets.values.update {spreadsheetId, range: "Pipeline!D7", valueInputOption: "USER_ENTERED", requestBody: {values: [["Signed"]]}}. Several ranges: values.batchUpdate {requestBody: {valueInputOption, data: [{range, values}]}}.
Add a row: spreadsheets.values.append {spreadsheetId, range: "Pipeline!A1", valueInputOption: "USER_ENTERED", insertDataOption: "INSERT_ROWS", requestBody: {values: [[...in column order]]}}.
Structure and formatting: spreadsheets.batchUpdate {requestBody: {requests: [...]}}: addSheet, insertDimension (columns/rows), repeatCell with userEnteredFormat (bold, colours, number formats), autoResizeDimensions, sortRange, setBasicFilter.
Always read the header row first and use its exact column names; find the row by the text the user named. Formulas start with "=" (USER_ENTERED evaluates them). For questions ("what's the pipeline total"), read and compute; answer with the number.`,

  slides: `Slides (service "slides")
Read: read_file gives numbered slide text. Structure: presentations.get {presentationId, fields: "slides(objectId,pageElements(objectId,shape(text(textElements(textRun(content))))))"}.
Change words: presentations.batchUpdate {presentationId, requestBody: {requests: [{replaceAllText: {containsText: {text, matchCase: true}, replaceText, pageObjectIds?: [the slide's objectId]}}]}}. pageObjectIds limits it to one slide ("on slide 4").
Text in one box: deleteText {objectId, textRange: {type: "ALL"}} then insertText {objectId, text}. New slide: createSlide {slideLayoutReference: {predefinedLayout: "TITLE_AND_BODY"}}. Layout and images are out of scope on a lens: offer to do it as a doc or a comment instead.`,

  tasks: `Tasks (service "tasks")
Lists: tasklists.list. Open tasks: tasks.list {tasklist: "@default", showCompleted: false}.
Add: tasks.insert {tasklist: "@default", requestBody: {title, notes?, due?: "2026-12-04T00:00:00.000Z"}}. Done: tasks.patch {tasklist, task, requestBody: {status: "completed"}}. Users on Notion keep tasks there: use create_task, which files into the list they picked.`,

  people: `Contacts (service "people")
Find: find_contact (their contacts and people from their mail). Raw: people.searchContacts {query, readMask: "names,emailAddresses,organizations,phoneNumbers"}; otherContacts.search {query, readMask: "names,emailAddresses"}.
Save: people.createContact {requestBody: {names: [{givenName, familyName}], emailAddresses: [{value}], organizations: [{name, title}], phoneNumbers: [{value}]}}. Take details exactly as written in their signature. Update: people.updateContact {resourceName, updatePersonFields: "phoneNumbers", requestBody: {etag, phoneNumbers}}.`,
}
