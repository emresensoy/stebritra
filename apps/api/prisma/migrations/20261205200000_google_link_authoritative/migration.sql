-- Whether Google was authoritative for the account's email when googleSub was set (null: before this column).
ALTER TABLE "User" ADD COLUMN "googleLinkAuthoritative" BOOLEAN;
