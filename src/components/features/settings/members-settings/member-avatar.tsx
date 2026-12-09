import ProfileIcon from "#/icons/profile.svg?react";

interface MemberAvatarProps {
  src: string | null | undefined;
}

/** A member's or invitee's picture; decorative, since the name sits beside it. */
export function MemberAvatar({ src }: MemberAvatarProps) {
  if (!src) {
    return (
      <ProfileIcon
        aria-hidden
        width={24}
        height={24}
        className="size-6 shrink-0 text-muted"
      />
    );
  }
  return (
    <img
      src={src}
      alt=""
      referrerPolicy="no-referrer"
      className="size-6 shrink-0 rounded-full"
    />
  );
}
