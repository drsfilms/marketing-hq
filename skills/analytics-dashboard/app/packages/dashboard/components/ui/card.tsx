import type { HTMLAttributes } from "react";

import { cn } from "@/lib/utils";

type Props = HTMLAttributes<HTMLDivElement>;

export const Card = ({ className, ...props }: Props) => <div className={cn("min-w-0 rounded-lg border bg-card text-card-foreground shadow-sm", className)} {...props} />;
export const CardHeader = ({ className, ...props }: Props) => <div className={cn("space-y-1 p-4 pb-2", className)} {...props} />;
export const CardTitle = ({ className, ...props }: HTMLAttributes<HTMLHeadingElement>) => <h2 className={cn("font-semibold leading-tight", className)} {...props} />;
export const CardDescription = ({ className, ...props }: HTMLAttributes<HTMLParagraphElement>) => <p className={cn("text-sm text-muted-foreground", className)} {...props} />;
export const CardContent = ({ className, ...props }: Props) => <div className={cn("p-4 pt-0", className)} {...props} />;
